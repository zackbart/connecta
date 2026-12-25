import { Cause, Context, Effect, Exit, Schema } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { chargeConnectorCall } from "../src/call-admission-context.js";
import { callClassification } from "../src/call-classification.js";
import { recordRecovery } from "../src/call-recovery.js";
import { knownProviderFailure } from "../src/provider-call-facts.js";
import { callerOf } from "../src/connector-caller.js";
import { api } from "../src/connectors/api.js";
import { guardedFetch } from "../src/connectors/guarded-fetch.js";
import { remoteMcp } from "../src/connectors/remote-mcp.js";
import { authorizingContext } from "../src/auth/downstream-oauth.js";
import { deriveContext } from "../src/derived-context.js";
import { ConnectorCallError } from "../src/errors.js";
import { CredentialVault } from "../src/credentials.js";
import { memoryStorage } from "../src/storage/memory.js";
import { createMetaTools } from "../src/meta-tools.js";
import {
  bindProviderResponse,
  handoffProviderRequest,
  isRecordingFetch,
  knownCallFailure,
  openLogicalCall,
  providerRequest,
  recordingFetch,
  responseProviderRequest,
  takeProviderHandoff,
  tracksEveryRequest,
} from "../src/provider-call.js";
import {
  Budget,
  type CallLease,
  Classification,
  Credentials,
  Ledger,
  Recovery,
  Signal,
  callFromContext,
  contextView,
  deriveView,
  duringViewEffect,
  openRequest,
  requestClosed,
  serviceFor,
  settleOnClose,
  viewSecrets,
  viewServices,
  viewSignal,
} from "../src/runtime/call.js";
import { CatalogService, DiscoveryPolicyError } from "../src/catalog-service.js";
import { InvocationService } from "../src/invocation.js";
import { read } from "../src/http/tools.js";
import { resultSafety } from "../src/http/safety.js";
import { errors as tithelyErrors } from "../src/providers/tithely/api.js";
import { RequestScope, requestOwner } from "../src/runtime/request-scope.js";
import { getNativeStorage } from "../src/runtime/native-storage.js";
import { Storage } from "../src/runtime/services.js";
import { storageGet, storageSet, storageDelete, storageList, storageCompareAndSet } from "../src/runtime/storage.js";
import { registryProgram } from "../src/runtime/registry.js";
import { SharedRead } from "../src/runtime/shared-read.js";
import { authRecoveryFacts, recordAuthFailure, recordCallEntry } from "../src/invocation-auth.js";
import { recordedService } from "../src/runtime/call.js";
import { sentSecretsForRequest } from "../src/sent-secrets.js";
import * as runner from "../src/runtime/run.js";
import { callEntry } from "../src/runtime/call-entry.js";
import { fromSignal, runEdge, withDeadlineEffect } from "../src/runtime/run.js";
import {
  claimConnectorScopeCleanup,
  closeConnectorScope,
  connectorScopeCleanupClaimed,
} from "../src/connector-scope.js";
import { httpDownstream } from "./fixtures/downstream-mcp.js";
import { NODE, WORKERS } from "./fixtures/runtime-tags.js";
import { makeRegistry, required, TEST_VAULT_KEY } from "./helpers.js";
import type { Connector, ConnectorContext } from "../src/types.js";
import { connectorWith } from "./fixtures/connectors.js";
import { connectorContext } from "./fixtures/misc.js";
import { credentialProbe } from "../src/runtime/credential-probe.js";
import type { RegistryView } from "../src/registry.js";

const BASE = "https://connecta.example";
afterEach(() => vi.unstubAllGlobals());
async function nativeFailure(effect: Effect.Effect<unknown, unknown>): Promise<unknown> {
  const result = await runEdge(Effect.result(effect));
  expect(result._tag).toBe("Failure");
  if (result._tag !== "Failure") throw new Error("Expected a typed native failure");
  return result.failure;
}
function fixture(handler: (ctx: ConnectorContext) => Promise<unknown>, credential = false) {
  return api("crm", {
    ...(credential ? { credential: { label: "Token" } } : {}),
    tools: [
      {
        name: "run",
        description: "Read a record.",
        annotations: { readOnlyHint: true },
        handler: (_, ctx) => handler(ctx),
      },
    ],
  });
}

describe("live call services (B.1)", () => {
  it(
    "INV-7: a service and Promise view kept past invocation refuse credentials and charge, and drop late recovery",
    WORKERS,
    async () => {
      let view!: ConnectorContext;
      let services!: ReturnType<typeof viewServices>;
      const storage = memoryStorage();
      const vault = new CredentialVault(storage, TEST_VAULT_KEY);
      await vault.set("crm", "call-services-secret-123", "alice");
      const registry = makeRegistry(
        [
          fixture(async (ctx) => {
            view = ctx;
            services = viewServices(ctx);
            return {};
          }, true),
        ],
        { storage, credentialVault: vault },
      );
      await createMetaTools(registry, BASE).callTool({ address: "crm.run" });
      await expect(runEdge(Context.get(services, Credentials).values)).rejects.toThrow(/call has ended/);
      await expect(runEdge(Context.get(services, Budget).charge)).rejects.toThrow(/call has ended/);
      await expect(view.credential!.getAll()).rejects.toThrow(/call has ended/);
      await expect(chargeConnectorCall(deriveContext(view, {}))).rejects.toThrow(/call has ended/);
      expect(() => recordRecovery(view, { idempotencyKey: "late" })).not.toThrow();
      await runEdge(Context.get(services, Recovery).record({ idempotencyKey: "late" }));
      expect(serviceFor(view, Signal)?.aborted).toBe(true);
    },
  );

  it.each(["call", "request"] as const)(
    "INV-7: closing the %s promptly settles paused credentials and budget through a registry view",
    WORKERS,
    async (boundary) => {
      const seen: AbortSignal[] = [];
      const scope = {};
      const paused = (signal: AbortSignal) => {
        seen.push(signal);
        return new Promise<never>(() => {});
      };
      const registry = makeRegistry([fixture(async () => ({}))]);
      const operation = registry.contextFor("crm", BASE, scope);
      const lease = callFromContext(operation, "read", { credentials: paused, charge: paused });
      const view = contextView(
        lease,
        deriveContext(operation, { credential: { get: async () => null, getAll: async () => null } }),
      );
      const credentials = view.credential!.getAll().catch((error: unknown) => error);
      const budget = chargeConnectorCall(view).catch((error: unknown) => error);
      expect(seen).toHaveLength(2);
      (boundary === "call" ? lease : openRequest(scope)).close();
      for (const result of await Promise.all([credentials, budget]))
        expect(result).toMatchObject({ code: "connector_call_failed" });
      expect(seen.every((signal) => signal.aborted)).toBe(true);
    },
  );

  it("INV-7: a caller's signal facade revokes its call without throwing, aborting before any detach, and a failed detach is reported once at close", () => {
    const failure = new Error("this facade cannot remove a listener");
    const listeners = new Set<() => void>();
    let lease!: CallLease;
    let abortedAtDetach: boolean | undefined;
    const facade = {
      aborted: false,
      reason: undefined as unknown,
      addEventListener: (_type: string, listener: () => void) => listeners.add(listener),
      removeEventListener: () => {
        abortedAtDetach = Context.get(lease.services, Signal)?.aborted;
        throw failure;
      },
      abort(reason: unknown) {
        facade.aborted = true;
        facade.reason = reason;
        for (const listener of listeners) listener();
      },
    };
    const registry = makeRegistry([fixture(async () => ({}))]);
    lease = callFromContext(registry.contextFor("crm", BASE, {}), "read", {
      signal: facade as unknown as AbortSignal,
    });
    const reason = new Error("caller left");
    expect(() => facade.abort(reason)).not.toThrow();
    expect(Context.get(lease.services, Signal)?.reason).toBe(reason);
    expect(abortedAtDetach).toBe(true);
    let closing: unknown;
    try {
      lease.close();
    } catch (error) {
      closing = error;
    }
    expect(closing).toBeInstanceOf(AggregateError);
    expect(closing).toMatchObject({ message: "Closing the call: signal cleanup failed.", errors: [failure] });
    expect(() => lease.close()).not.toThrow();
  });

  it("INV-7: binds a context to the request scope it acquires after first use, so that request redacts its secrets and ends it", () => {
    const ctx = connectorContext();
    viewSecrets(ctx);
    const scope = {};
    ctx.requestScope = scope;
    viewSecrets(ctx).secret("late-bound-secret-123");
    expect(sentSecretsForRequest(scope).contains("late-bound-secret-123")).toBe(true);
    expect(requestClosed(ctx)).toBe(false);
    openRequest(scope).close();
    expect(requestClosed(ctx)).toBe(true);
  });

  it.each([
    [
      "a context first used under an explicit scope",
      () => {
        const ctx = { ...connectorContext(), requestScope: {} };
        viewSecrets(ctx);
        return { moved: ctx, home: ctx.requestScope };
      },
    ],
    [
      "the origin of a derived context",
      () => {
        const ctx = connectorContext();
        deriveView(ctx, {});
        return { moved: ctx, home: ctx };
      },
    ],
    [
      "a call view",
      () => {
        const ctx = connectorContext();
        return { moved: contextView(callFromContext(ctx, "read"), ctx), home: ctx };
      },
    ],
  ])("INV-7: never moves %s to a requestScope assigned later", (_case, setup) => {
    const { moved, home } = setup();
    const later = {};
    moved.requestScope = later;
    viewSecrets(moved).secret("bound-secret-123456");
    expect(sentSecretsForRequest(home).contains("bound-secret-123456")).toBe(true);
    expect(sentSecretsForRequest(later).contains("bound-secret-123456")).toBe(false);
    openRequest(later).close();
    expect(requestClosed(moved)).toBe(false);
    openRequest(home).close();
    expect(requestClosed(moved)).toBe(true);
  });

  it("INV-7: once a request admits a call, a context opens no call without that call's budget, though an explicit anonymous probe still runs", async () => {
    const registry = makeRegistry([fixture(async () => ({}))]);
    const scope = {};
    const early = registry.contextFor("crm", BASE, scope);
    viewSecrets(early);
    const operation = registry.contextFor("crm", BASE, scope);
    const view = contextView(callFromContext(operation, "read", { admitted: true }), operation);
    expect(() => callFromContext(early, "read")).toThrow(/call has ended/);
    expect(() => callFromContext(operation, "read")).toThrow(/call has ended/);
    expect(() => callFromContext(view, "read")).not.toThrow();
    await expect(
      credentialProbe(view, { value: "probe-secret-123" }, async (probe) => probe.credential!.get()),
    ).resolves.toBe("probe-secret-123");
  });

  it("INV-7: a spread copy of a context has no authority once its request admitted a call or closed", () => {
    const registry = makeRegistry([fixture(async () => ({}))]);
    const standalone = { ...registry.contextFor("crm", BASE, {}) };
    expect(() => viewSecrets(standalone)).not.toThrow();
    const scope = {};
    const operation = registry.contextFor("crm", BASE, scope);
    const view = contextView(callFromContext(operation, "read", { admitted: true }), operation);
    const closing = registry.contextFor("crm", BASE, {});
    openRequest(closing.requestScope!).close();
    for (const copy of [{ ...view }, { ...operation }, { ...closing }]) {
      expect(() => viewSecrets(copy)).toThrow(/call has ended/);
      expect(() => deriveView(copy, {})).toThrow(/call has ended/);
      expect(() => viewServices(copy)).toThrow(/call has ended/);
    }
  });

  it("INV-7: request-owned work follows the request's own signal, never the call's deadline or lease", () => {
    const registry = makeRegistry([fixture(async () => ({}))]);
    const request = new AbortController();
    const deadline = new AbortController();
    const operation = registry.contextFor("crm", BASE, {}, { signal: deadline.signal });
    const lease = callFromContext(operation, "read", { admitted: true, requestSourceSignal: request.signal });
    const view = contextView(lease, operation);
    const owned = [viewSignal(view, true), viewSignal(operation, true)];
    const callOwned = viewSignal(view);
    lease.close();
    deadline.abort(new Error("the invocation deadline ended with its call"));
    expect(callOwned.aborted).toBe(true);
    expect(owned.map((signal) => signal.aborted)).toEqual([false, false]);
    expect([viewSignal(view, true).aborted, viewSignal(operation, true).aborted]).toEqual([false, false]);
    const reason = new Error("caller left");
    request.abort(reason);
    expect(owned.map((signal) => signal.reason)).toEqual([reason, reason]);
  });

  it.each(["call", "transport"] as const)(
    "INV-7: a derived transport signal, native or a facade, adds to its call's wait and never replaces it: the %s ends the wait",
    (ending) => {
      const registry = makeRegistry([fixture(async () => ({}))]);
      const operation = registry.contextFor("crm", BASE, {});
      for (const kind of ["native", "facade"] as const) {
        const lease = callFromContext(operation, "read");
        const transport = new AbortController();
        const listeners = new Set<() => void>();
        const facade = {
          get aborted() {
            return transport.signal.aborted;
          },
          get reason() {
            return transport.signal.reason as unknown;
          },
          addEventListener: (_type: string, listener: () => void) => listeners.add(listener),
          removeEventListener: (_type: string, listener: () => void) => listeners.delete(listener),
        };
        transport.signal.addEventListener("abort", () => listeners.forEach((listener) => listener()));
        const signal = kind === "native" ? transport.signal : (facade as unknown as AbortSignal);
        const wait = viewSignal(deriveView(contextView(lease, operation), { signal }));
        expect(wait.aborted).toBe(false);
        if (ending === "call") lease.close();
        else transport.abort(new Error("transport timeout"));
        expect(wait.aborted).toBe(true);
      }
    },
  );

  it("INV-7: reads a caller's signal facade that never fires abort at each boundary and after awaited work, entering work synchronously", async () => {
    const registry = makeRegistry([fixture(async () => ({}))]);
    const reason = new Error("caller left without an abort event");
    const quiet = () => {
      const state = { aborted: false };
      const facade = {
        get aborted() {
          return state.aborted;
        },
        get reason() {
          return state.aborted ? reason : undefined;
        },
        addEventListener: () => {},
        removeEventListener: () => {},
      };
      return { state, ctx: registry.contextFor("crm", BASE, {}, { signal: facade as unknown as AbortSignal }) };
    };
    const boundary = quiet();
    expect(viewSignal(boundary.ctx).aborted).toBe(false);
    boundary.state.aborted = true;
    expect(viewSignal(boundary.ctx).reason).toBe(reason);
    const promised = quiet();
    let entered = false;
    const settled = settleOnClose(promised.ctx, async () => {
      entered = true;
      await Promise.resolve();
      promised.state.aborted = true;
      return "late";
    });
    expect(entered).toBe(true);
    await expect(settled).rejects.toBe(reason);
    const native = quiet();
    const effect = duringViewEffect(native.ctx, () =>
      Effect.sync(() => {
        native.state.aborted = true;
        return "late";
      }),
    );
    expect(await runEdge(Effect.flip(effect))).toBe(reason);
  });

  it("INV-7: binds a caller signal shared by two requests once per request, so closing one never ends the other's wait", () => {
    const registry = makeRegistry([fixture(async () => ({}))]);
    const caller = new AbortController();
    const [first, second] = [{}, {}].map((scope) => registry.contextFor("crm", BASE, scope, { signal: caller.signal }));
    const waits = [viewSignal(first!), viewSignal(second!)];
    openRequest(first!.requestScope!).close();
    expect(waits.map((wait) => wait.aborted)).toEqual([true, false]);
    expect(viewSignal(second!).aborted).toBe(false);
  });

  it("INV-7: a call opened from a view of a call that already ended is closed at once", () => {
    const registry = makeRegistry([fixture(async () => ({}))]);
    const operation = registry.contextFor("crm", BASE, {});
    const outer = callFromContext(operation, "read");
    const view = contextView(outer, operation);
    const nested = callFromContext(view, "read");
    expect(nested.closed()).toBe(false);
    outer.close();
    expect(nested.closed()).toBe(true);
    expect(callFromContext(view, "read").closed()).toBe(true);
  });

  it.each([
    [
      "an already-aborted caller signal",
      (registry: RegistryView) => registry.contextFor("crm", BASE, {}, { signal: AbortSignal.abort() }),
    ],
    [
      "a request that already closed",
      (registry: RegistryView) => {
        const ctx = registry.contextFor("crm", BASE, {});
        openRequest(ctx.requestScope!).close();
        return ctx;
      },
    ],
  ] as const)("INV-7: a call opened under %s is closed at once", (_case, open) => {
    const registry = makeRegistry([fixture(async () => ({}))]);
    expect(
      callFromContext(registry.contextFor("crm", BASE, {}, { signal: new AbortController().signal }), "read").closed(),
    ).toBe(false);
    expect(callFromContext(open(registry), "read").closed()).toBe(true);
  });

  it("INV-7: a closed call starts no credential read and no charge", async () => {
    const registry = makeRegistry([fixture(async () => ({}))]);
    const started: string[] = [];
    const lease = callFromContext(registry.contextFor("crm", BASE, {}), "read", {
      credentials: async () => (started.push("credentials"), null),
      charge: async () => void started.push("charge"),
    });
    await runEdge(Context.get(lease.services, Credentials).values);
    await runEdge(Context.get(lease.services, Budget).charge);
    expect(started).toEqual(["credentials", "charge"]);
    lease.close();
    await expect(runEdge(Context.get(lease.services, Credentials).values)).rejects.toThrow(/call has ended/);
    await expect(runEdge(Context.get(lease.services, Budget).charge)).rejects.toThrow(/call has ended/);
    expect(started).toEqual(["credentials", "charge"]);
  });

  it("INV-7: refuses a credential whose read lands as its call closes, and records no recovery fact after close", async () => {
    const registry = makeRegistry([fixture(async () => ({}))]);
    const recorded: Array<Readonly<Record<string, string>>> = [];
    const lease: CallLease = callFromContext(registry.contextFor("crm", BASE, {}), "write", {
      credentialsEffect: Effect.sync(() => {
        lease.close();
        return { value: "landed-as-call-closed" };
      }),
      record: (facts) => recorded.push(facts),
    });
    const recovery = Context.get(lease.services, Recovery);
    await runEdge(recovery.record({ idempotencyKey: "open" }));
    recovery.recordNow!({ requestId: "open" });
    const read = await runEdge(Effect.result(Context.get(lease.services, Credentials).values));
    expect(read).toMatchObject({ _tag: "Failure", failure: { code: "connector_call_failed" } });
    await runEdge(recovery.record({ idempotencyKey: "late" }));
    recovery.recordNow!({ requestId: "late" });
    expect(recorded).toEqual([{ idempotencyKey: "open" }, { requestId: "open" }]);
  });

  it("INV-9: a lease with no ledger of its own still marks each request dispatched, once, and none after it closes", () => {
    const registry = makeRegistry([fixture(async () => ({}))]);
    const lease = callFromContext(registry.contextFor("crm", BASE, {}), "write");
    const ledger = Context.get(lease.services, Ledger);
    const request = ledger.open({ auxiliary: false, provider: "crm", method: "POST" });
    const unsent = ledger.open({ auxiliary: false, provider: "crm", method: "POST" });
    expect(request.dispatched).toBe(false);
    ledger.dispatch(request);
    expect(request.dispatched).toBe(true);
    expect(() => ledger.dispatch(request)).toThrow("Provider request already dispatched.");
    lease.close();
    expect(() => ledger.open({ auxiliary: false, provider: "crm", method: "GET" })).toThrow(/call has ended/);
    expect(() => ledger.dispatch(unsent)).toThrow(/call has ended/);
    expect(unsent.dispatched).toBe(false);
  });

  it(
    "INV-4 INV-10: discovery, status and startAuth views carry each scoped pool's caller; a spread carries none",
    NODE,
    async () => {
      const seen: Array<[string, string | undefined, string | undefined]> = [];
      const observe = (operation: string, ctx: ConnectorContext) => {
        seen.push([operation, callerOf(ctx)?.identity.actor.id, callerOf(ctx)?.pool]);
        expect(callerOf({ ...ctx })).toBeUndefined();
      };
      const connector = {
        id: "crm",
        kind: "api" as const,
        listTools: async (ctx: ConnectorContext) => {
          observe("discovery", deriveContext(ctx, {}));
          return [];
        },
        status: async (ctx: ConnectorContext) => {
          observe("status", ctx);
          return { state: "ok" as const };
        },
        startAuth: async (ctx: ConnectorContext) => {
          observe("startAuth", authorizingContext(ctx));
          return { state: "ok" as const };
        },
        callTool: async () => ({}),
      };
      const registry = makeRegistry([connector]);
      for (const [id, pool] of [
        ["alice", "crm"],
        ["bob", "tickets"],
      ] as const) {
        const view = registry.scoped({
          connectorIds: ["crm"],
          caller: {
            authenticated: true,
            identity: { actor: { kind: "human", id, namespace: "test" }, interactive: true },
            pool,
          },
        });
        const scope = {};
        await view.getTools("crm", BASE, scope);
        await expect(view.statusFor("crm", BASE, scope)).resolves.toMatchObject({ state: "ok" });
        await connector.startAuth(view.contextFor("crm", BASE, scope));
      }
      expect(seen).toEqual([
        ["discovery", "alice", "crm"],
        ["status", "alice", "crm"],
        ["startAuth", "alice", "crm"],
        ["discovery", "bob", "tickets"],
        ["status", "bob", "tickets"],
        ["startAuth", "bob", "tickets"],
      ]);
    },
  );

  it("INV-7: a request-owned MCP session outlives its call and closes with its request", WORKERS, async () => {
    let slow = false;
    let sent!: () => void;
    const pendingSend = new Promise<void>((resolve) => {
      sent = resolve;
    });
    const downstream = httpDownstream((server) =>
      server.registerTool(
        "read",
        { description: "Read.", inputSchema: z.object({}), annotations: { readOnlyHint: true } },
        async () => {
          if (slow) {
            sent();
            return new Promise<never>(() => {});
          }
          return { content: [{ type: "text", text: "ok" }] };
        },
      ),
    );
    const remote = remoteMcp("crm", { url: downstream.url, _transportFactory: downstream.transport });
    const registry = makeRegistry([remote]);
    const scope = {};
    const tools = createMetaTools(registry, BASE, { requestScope: scope });
    expect((await tools.callTool({ address: "crm.read" })).isError).not.toBe(true);
    expect((await tools.callTool({ address: "crm.read" })).isError).not.toBe(true);
    slow = true;
    const pending = tools.callTool({ address: "crm.read" });
    await pendingSend;
    openRequest(scope).close();
    expect((await pending).isError).toBe(true);
    await expect(remote.listTools(registry.contextFor("crm", BASE, scope))).rejects.toThrow(/scope|ended/i);
  });

  it.each([0, 1, 2])(
    "INV-7: throwing request finalizer %i stops no cleanup and observes revoked registry views",
    NODE,
    async (position) => {
      const scope = {};
      const registry = makeRegistry([fixture(async () => ({}))]);
      const view = registry.contextFor(
        "crm",
        BASE,
        scope,
        {},
        {
          connectorIds: "all",
          caller: {
            identity: { actor: { kind: "human", namespace: "test", id: "alice" }, interactive: true },
            authenticated: true,
          },
        },
      );
      const lease = callFromContext(view, "read");
      contextView(lease, view);
      const request = openRequest(scope);
      const ran: number[] = [];
      for (const index of [0, 1, 2])
        request.own(() => {
          expect(callerOf(view)).toBeUndefined();
          expect(lease.closed()).toBe(true);
          ran.push(index);
          if (index === position) throw new Error("cleanup failed");
        });
      expect(request.close).toThrow(AggregateError);
      expect(ran).toEqual([2, 1, 0]);
      expect(request.close).not.toThrow();
    },
  );

  it(
    "INV-4 INV-9: the api Effect entry receives the admitted caller and served classification and invocation owns recovery",
    NODE,
    async () => {
      const connector = tracksEveryRequest(
        api("crm", {
          tools: [
            {
              name: "run",
              description: "Read.",
              annotations: { readOnlyHint: true },
              handler: async (_, ctx) => {
                expect(callerOf(ctx)?.identity.actor.id).toBe("alice");
                expect(callClassification(ctx)).toBe("write");
                recordRecovery(deriveContext(ctx, {}), { idempotencyKey: "recorded-before-deadline" });
                throw new ConnectorCallError("timeout", "Lost reply.");
              },
            },
          ],
        }),
      );
      expect(callEntry(connector, connector.callTool)).toBeDefined();
      const registry = makeRegistry([connector], { classification: { crm: { run: "write" } } });
      const view = registry.scoped({
        connectorIds: ["crm"],
        caller: {
          identity: { actor: { kind: "human", namespace: "test", id: "alice" }, interactive: true },
          authenticated: true,
        },
      });
      const result = await createMetaTools(view, BASE).callDestructiveTool({
        address: "crm.run",
        args: { caller: "bob", classification: "read" },
      });
      expect(JSON.parse(required(result.content[0]).text!)).toMatchObject({
        error: { uncertainCall: { recovery: { idempotencyKey: "recorded-before-deadline" } } },
      });
    },
  );

  it(
    "INV-4 INV-5 INV-10: credential probes receive anonymous read services and revoke candidate credentials on return",
    NODE,
    async () => {
      let retained!: ConnectorContext;
      const connector = api("crm", {
        tools: [],
        testCredential: async (_value, ctx) => {
          retained = ctx;
          expect(callerOf(ctx)).toBeUndefined();
          expect(Context.get(viewServices(ctx), Classification)).toBe("read");
          expect(await ctx.credential!.get()).toBe("candidate-secret-1234");
          await chargeConnectorCall(ctx);
          return { ok: true };
        },
      });
      const registry = makeRegistry([connector]);
      const operation = registry.contextFor(
        "crm",
        BASE,
        {},
        {},
        {
          connectorIds: "all",
          caller: {
            authenticated: true,
            identity: { actor: { kind: "human", namespace: "test", id: "alice" }, interactive: true },
          },
        },
      );
      expect(await connector.testCredential!("candidate-secret-1234", operation)).toEqual({ ok: true });
      await expect(retained.credential!.getAll()).rejects.toThrow(/call has ended/);
    },
  );

  it("INV-7 INV-9: request revocation retains the logical write ledger for settlement", WORKERS, async () => {
    const scope = {};
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({}, { status: 401 })),
    );
    const connector = api("crm", {
      tools: [
        {
          name: "write",
          description: "Write.",
          annotations: { readOnlyHint: false },
          handler: async (_, ctx) => {
            await ctx.fetch("https://tickets.example/notes", { method: "POST" });
            openRequest(scope).close();
            return {};
          },
        },
      ],
    });
    const result = await createMetaTools(makeRegistry([connector]), BASE, { requestScope: scope }).callDestructiveTool({
      address: "crm.write",
    });
    expect(JSON.parse(required(result.content[0]).text!)).toMatchObject({
      error: { code: "auth_required", writeOutcome: "unknown", retryable: false },
    });
  });

  it(
    "INV-7 INV-9: an outer api call revokes a nested call paused in authentication before it can send",
    WORKERS,
    async () => {
      let entered!: () => void;
      const prepared = new Promise<void>((resolve) => {
        entered = resolve;
      });
      let release!: () => void;
      const auth = new Promise<void>((resolve) => {
        release = resolve;
      });
      const fetch = vi.fn(async () => Response.json({ ok: true }));
      const transport = guardedFetch({
        provider: "Tickets",
        baseUrl: "https://tickets.example",
        maxResponseBytes: 1024,
        authenticate: async () => {
          entered();
          await auth;
          return {};
        },
        fetch,
      });
      const inner = api("tickets", {
        tools: [
          {
            name: "write",
            description: "Write.",
            annotations: { readOnlyHint: false },
            handler: (_, ctx) => transport({ method: "POST", path: "/notes" }, ctx, async () => ({})),
          },
        ],
      });
      let nested!: Promise<unknown>;
      let parent!: ConnectorContext;
      const outer = fixture(async (ctx) => {
        parent = ctx;
        nested = inner.callTool("write", {}, ctx).catch((error: unknown) => error);
        await prepared;
        return {};
      });
      const registry = makeRegistry([outer]);
      expect((await createMetaTools(registry, BASE).callTool({ address: "crm.run" })).isError).not.toBe(true);
      expect(serviceFor(parent, Signal)?.aborted).toBe(true);
      expect(await nested).toBeInstanceOf(Error);
      release();
      await Promise.resolve();
      expect(fetch).not.toHaveBeenCalled();
    },
  );
});

describe("native registry and request entry (D.1)", () => {
  it.each(["root", "scoped"] as const)(
    "INV-4 INV-8: inherited and decorated %s methods reach original shells and retain downstream error identity",
    WORKERS,
    async (kind) => {
      const connector = fixture(async () => ({}));
      delete connector.staticTools;
      const reason = new Error("catalog fixture unavailable");
      let unavailable = false;
      connector.listTools = async () => {
        if (unavailable) throw reason;
        return [{ name: "run", annotations: { readOnlyHint: true } }];
      };
      const registry = makeRegistry([connector]);
      const view: RegistryView = kind === "root" ? registry : registry.scoped({ connectorIds: ["crm"] });
      const original = view.getTools;
      const inherited = Object.create(view) as RegistryView;
      const scopes = [{}, {}, {}, {}];
      try {
        expect(await runEdge(registryProgram(inherited, "getTools", "crm", BASE, scopes[0]))).toMatchObject([
          { name: "run", classification: "read" },
        ]);
        const decorated = vi.fn(function (this: RegistryView, ...args: Parameters<RegistryView["getTools"]>) {
          return original.apply(this, args);
        });
        view.getTools = decorated;
        for (const [index, receiver] of [view, inherited].entries()) {
          expect(await runEdge(registryProgram(receiver, "getTools", "crm", BASE, scopes[index + 1]))).toMatchObject([
            { name: "run", classification: "read" },
          ]);
        }
        expect(decorated).toHaveBeenCalledTimes(2);
        unavailable = true;
        expect(await nativeFailure(registryProgram(inherited, "getTools", "crm", BASE, scopes[3]))).toBe(reason);
        expect(decorated).toHaveBeenCalledTimes(3);
      } finally {
        view.getTools = original;
        for (const scope of scopes) openRequest(scope).close();
      }
    },
  );

  it("INV-4 INV-8: native catalog policy refusals are recoverable typed failures", WORKERS, async () => {
    const service = new CatalogService(makeRegistry([fixture(async () => ({}))]), BASE);
    try {
      expect(await nativeFailure(service.loadConnectorEffect("missing"))).toMatchObject({
        message: 'Unknown connector "missing"',
      });
      for (const operation of [
        service.searchEffect({ limit: 0 }),
        service.describeEffect({ addresses: Array(101).fill("crm.run") }),
      ]) {
        const error = await nativeFailure(operation);
        expect(error).toBeInstanceOf(DiscoveryPolicyError);
        expect(error).toMatchObject({ code: "invalid_args" });
      }
      expect(
        await runEdge(service.searchEffect({ limit: 0 }).pipe(Effect.catch((error) => Effect.succeed(error)))),
      ).toBeInstanceOf(DiscoveryPolicyError);
    } finally {
      openRequest(service.requestScope).close();
    }
  });

  it(
    "INV-13: every native catalog entry preserves an original thrown sentinel for Effect.result",
    WORKERS,
    async () => {
      const sentinel = { source: "catalog fixture" };
      const throws = () => {
        throw sentinel;
      };
      const registry = makeRegistry([fixture(async () => ({}))]);
      const tool = Object.defineProperty({ name: "run" }, "description", { enumerable: true, get: throws });
      const get = vi.spyOn(registry, "getTools").mockResolvedValue([tool]);
      const service = new CatalogService(registry, BASE);
      try {
        expect(await nativeFailure(service.loadConnectorEffect("crm"))).toBe(sentinel);
        expect(
          await nativeFailure(service.loadConnectorEffect("crm", Object.defineProperty({}, "signal", { get: throws }))),
        ).toBe(sentinel);
        expect(await nativeFailure(service.searchEffect(Object.defineProperty({}, "query", { get: throws })))).toBe(
          sentinel,
        );
        expect(await nativeFailure(service.describeEffect(Object.defineProperty({}, "address", { get: throws })))).toBe(
          sentinel,
        );
        const list = vi.spyOn(registry, "listConnectors").mockImplementation(throws);
        try {
          const program = service.listCatalogsEffect();
          expect(await nativeFailure(program)).toBe(sentinel);
        } finally {
          list.mockRestore();
        }
      } finally {
        get.mockRestore();
        openRequest(service.requestScope).close();
      }
    },
  );

  it(
    "INV-9 INV-13: native API validation failures keep their original identity and dispatch nothing",
    WORKERS,
    async () => {
      const handler = vi.fn(async () => true);
      const tool = {
        name: "run",
        description: "Read a fixture.",
        annotations: { readOnlyHint: true },
        inputSchema: { type: "object", required: ["id"], properties: { id: { type: "string" } } },
        handler,
      };
      const connector = api("crm", { tools: [tool] });
      const registry = makeRegistry([connector]);
      const scope = {};
      const operation = registry.contextFor("crm", BASE, scope);
      const lease = callFromContext(operation, "read", { admitted: true });
      const view = contextView(lease, operation);
      const entry = callEntry(connector, connector.callTool)!;
      const run = (name: string, args: {}) =>
        entry(name, args, undefined).pipe(Effect.provideContext(viewServices(view)));
      try {
        expect(await nativeFailure(run("missing", {}))).toMatchObject({
          message: 'Unknown tool "missing" on connector "crm"',
        });
        expect(await nativeFailure(run("run", {}))).toMatchObject({ code: "invalid_args" });
        const sentinel = new ConnectorCallError("invalid_args", "Fixture schema evaluation failed");
        Object.defineProperty(tool, "inputSchema", {
          get: () => {
            throw sentinel;
          },
        });
        expect(await nativeFailure(run("run", {}))).toBe(sentinel);
        await expect(connector.callTool("run", {}, view)).rejects.toBe(sentinel);
        expect(handler).not.toHaveBeenCalled();
      } finally {
        lease.close();
        openRequest(scope).close();
      }
    },
  );

  it("INV-7 INV-13: native API failure normalization leaves runner interruption intact", WORKERS, async () => {
    let entered!: () => void;
    const ready = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const connector = fixture(() => {
      entered();
      return new Promise<never>(() => {});
    });
    const registry = makeRegistry([connector]);
    const scope = {};
    const operation = registry.contextFor("crm", BASE, scope);
    const lease = callFromContext(operation, "read", { admitted: true });
    const view = contextView(lease, operation);
    const interrupt = new AbortController();
    const exits: Exit.Exit<unknown, unknown>[] = [];
    const pending = runEdge(
      callEntry(connector, connector.callTool)!("run", {}, undefined).pipe(
        Effect.provideContext(viewServices(view)),
        Effect.result,
        Effect.onExit((exit) =>
          Effect.sync(() => {
            exits.push(exit);
          }),
        ),
      ),
      { signal: interrupt.signal },
    );
    try {
      await ready;
      const reason = { source: "caller interrupt" };
      interrupt.abort(reason);
      await expect(pending).rejects.toBe(reason);
      expect(exits).toHaveLength(1);
      const exit = exits[0]!;
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(exit.cause.reasons.some(Cause.isInterruptReason)).toBe(true);
        expect(exit.cause.reasons.some(Cause.isFailReason)).toBe(false);
      }
    } finally {
      lease.close();
      openRequest(scope).close();
    }
  });

  it(
    "INV-7: completed native reads release request finalizers while active reads retain close ownership",
    WORKERS,
    async () => {
      const scope = {};
      const owner = requestOwner(scope);
      const order: string[] = [];
      owner.own(() => {
        order.push("first");
      });
      for (let index = 0; index < 40; index++) {
        const end = vi.fn();
        expect(await runEdge(new SharedRead(() => Effect.succeed(index), end, scope).join())).toBe(index);
        expect(end).toHaveBeenCalledExactlyOnceWith(true);
        expect(owner.finalizers).toHaveLength(1);
      }
      owner.retained.invocations.authFailures.set("crm", true);
      owner.own(() => {
        order.push("last");
      });
      let entered!: () => void;
      const ready = new Promise<void>((resolve) => {
        entered = resolve;
      });
      let cleaned = 0;
      const end = vi.fn(() => {
        order.push("active");
      });
      const read = new SharedRead(
        () =>
          Effect.callback<never>(() => {
            entered();
            return Effect.sync(() => {
              cleaned++;
            });
          }),
        end,
        scope,
      );
      const pending = runEdge(read.join()).catch((error: unknown) => error);
      await ready;
      expect(owner.finalizers).toHaveLength(3);
      owner.own(() => {
        order.push("tail");
      });
      owner.close();
      await pending;
      owner.close();
      expect(order).toEqual(["tail", "active", "last", "first"]);
      expect(cleaned).toBe(1);
      expect(end).toHaveBeenCalledExactlyOnceWith(false);
      expect(owner.finalizers).toHaveLength(0);
      expect(owner.retained.invocations.authFailures.get("crm")).toBe(true);
    },
  );

  it("creates no sent-secret matcher for a request owner that sends no data", () => {
    const owner = requestOwner({});
    owner.close();
    expect(owner.retained.secrets).toBeUndefined();
  });

  it("INV-13: a replaced handler runs instead of the maintained program registered for the original", async () => {
    const run = vi.fn(() => Effect.succeed(true));
    const tool = read(
      {
        errors: tithelyErrors,
        safety: resultSafety({
          review: "Fixture returns only an authored boolean.",
          sensitiveFields: { names: [], choice: "drop" },
        }),
      },
      { name: "native", description: "Read a fixture.", input: Schema.Struct({}), output: Schema.Boolean, run },
    );
    const replacement = vi.fn(async () => false);
    tool.handler = replacement;
    const registry = makeRegistry([api("crm", { tools: [tool] })]);
    const catalog = new CatalogService(registry, BASE, {});
    const outcome = await new InvocationService(registry, catalog).invoke("crm.native", {}, { source: "call_tool" });
    expect(outcome).toMatchObject({ ok: true, value: false });
    expect(replacement).toHaveBeenCalledTimes(1);
    expect(run).not.toHaveBeenCalled();
  });

  it(
    "INV-7 INV-13: a maintained program shares one request owner and one Promise edge through invocation",
    WORKERS,
    async () => {
      const scope = {};
      let owner: ReturnType<typeof requestOwner> | undefined;
      const tool = read(
        {
          errors: tithelyErrors,
          safety: resultSafety({
            review: "Fixture returns only an authored boolean.",
            sensitiveFields: { names: [], choice: "drop" },
          }),
        },
        {
          name: "native",
          description: "Read a fixture.",
          input: Schema.Struct({}),
          output: Schema.Boolean,
          run: () =>
            Effect.gen(function* () {
              owner = yield* RequestScope;
              const credentials = yield* (yield* Credentials).values.pipe(Effect.orDie);
              expect(credentials).toEqual({ value: "native-secret-123456" });
              return true;
            }),
        },
      );
      const connector = api("crm", { credential: { label: "Token" }, tools: [tool] });
      const storage = memoryStorage();
      const vault = new CredentialVault(storage, TEST_VAULT_KEY);
      await vault.set("crm", "native-secret-123456", "alice");
      const registry = makeRegistry([connector], { storage, credentialVault: vault });
      const catalog = new CatalogService(registry, BASE, { requestScope: scope });
      const edge = vi.spyOn(runner, "runEdge");
      try {
        const outcome = await new InvocationService(registry, catalog).invoke(
          "crm.native",
          {},
          { source: "call_tool" },
        );
        expect(outcome).toMatchObject({ ok: true, value: true });
        expect(owner).toBe(requestOwner(scope));
        expect(edge).toHaveBeenCalledTimes(1);
      } finally {
        edge.mockRestore();
        openRequest(scope).close();
      }
    },
  );

  it(
    "INV-4 INV-7: request revocation retains redaction and auth facts without restoring live context authority",
    WORKERS,
    async () => {
      const scope = {};
      const registry = makeRegistry([fixture(async () => ({}))]);
      const operation = registry.contextFor("crm", BASE, scope);
      const lease = callFromContext(operation, "read", { admitted: true });
      const view = contextView(lease, operation);
      const owner = recordedService(view, RequestScope)!;
      sentSecretsForRequest(scope).secret("retained-secret-123456");
      recordCallEntry(
        scope,
        { address: "crm.run", classification: "read", fresh: true },
        { name: "run", classification: "read" },
      );
      recordAuthFailure(scope, "crm", true);
      openRequest(scope).close();
      expect(serviceFor(view, RequestScope)).toBeUndefined();
      expect(recordedService(view, RequestScope)).toBe(owner);
      expect(owner.retained.secrets!.redact("retained-secret-123456")).not.toContain("retained-secret");
      expect(await authRecoveryFacts(scope, "crm")).toMatchObject({
        writeEntered: false,
        unsafeEntered: false,
        eligible: true,
        reads: [{ address: "crm.run" }],
      });
      expect(await authRecoveryFacts({}, "crm")).toMatchObject({ eligible: false, reads: [] });
      expect(() => callFromContext({ ...view }, "read")).toThrow(/ended/);
    },
  );

  it("INV-7 INV-8: a native shared listing survives its first reader and ends with the request", WORKERS, async () => {
    const scope = {};
    const first = new AbortController();
    let signal!: AbortSignal;
    let entered!: () => void;
    const ready = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const read = new SharedRead(
      (owned) =>
        Effect.tryPromise({
          try: () => {
            signal = owned;
            entered();
            return new Promise<never>((_, reject) =>
              owned.addEventListener("abort", () => reject(owned.reason), { once: true }),
            );
          },
          catch: (error) => error,
        }),
      () => {},
      scope,
    );
    const one = runEdge(read.join(first.signal)).catch((error: unknown) => error);
    const two = runEdge(read.join()).catch((error: unknown) => error);
    await ready;
    const reason = new Error("first reader left");
    first.abort(reason);
    expect(await one).toBe(reason);
    expect(signal.aborted).toBe(false);
    openRequest(scope).close();
    expect(await two).toBeInstanceOf(Error);
    expect(signal.aborted).toBe(true);
  });

  it("INV-5 INV-6: native credential checks retain the Promise boundary's withheld read failure", async () => {
    const storage = memoryStorage();
    const vault = new CredentialVault(storage, TEST_VAULT_KEY);
    const malformed = Object.defineProperty({}, "value", {
      enumerable: true,
      get: () => {
        throw new Error("private-vault-read-text");
      },
    });
    vi.spyOn(vault, "getAll").mockResolvedValue(malformed);
    const registry = makeRegistry([fixture(async () => ({}), true)], { storage, credentialVault: vault });
    expect(await registry.credentialDriftFor("crm")).toBeUndefined();
    const outcome = await new InvocationService(registry, new CatalogService(registry, BASE)).invoke(
      "crm.run",
      {},
      { source: "call_tool" },
    );
    expect(outcome).toMatchObject({ ok: false, error: { code: "auth_required" }, dispatched: false });
    expect(JSON.stringify(outcome)).not.toContain("private-vault-read-text");
  });

  it("INV-4 INV-13: custom Promise stores keep their fallback across nested registry namespaces", async () => {
    const storage = memoryStorage();
    const methods = ["get", "set", "delete", "list", "compareAndSet"] as const;
    const calls = methods.map((method) => vi.spyOn(storage, method));
    const connector = { ...fixture(async () => ({})), authScope: "personal" as const };
    const registry = makeRegistry([connector], { storage });
    const view = registry.scoped({ connectorIds: ["crm"], principalKey: "alice" }).contextFor("crm", BASE);
    expect(getNativeStorage(view.storage)).toBeUndefined();
    await runEdge(
      Effect.gen(function* () {
        yield* storageSet("data:key", "first");
        expect(yield* storageGet("data:key")).toBe("first");
        expect(yield* storageCompareAndSet("data:key", "first", "next")).toBe(true);
        expect(yield* storageList("data:")).toEqual(["data:key"]);
        yield* storageDelete("data:key");
      }).pipe(Effect.provideService(Storage, view.storage)),
    );
    for (const call of calls) expect(call).toHaveBeenCalledTimes(1);
    const reason = new Error("custom store failure");
    calls[0]!.mockImplementation(() => {
      throw reason;
    });
    await expect(runEdge(storageGet("data:key").pipe(Effect.provideService(Storage, view.storage)))).rejects.toBe(
      reason,
    );
    calls[0]!.mockImplementation(() => "answered synchronously" as never);
    expect(await runEdge(storageGet("data:key").pipe(Effect.provideService(Storage, view.storage)))).toBe(
      "answered synchronously",
    );
  });

  it("INV-4: native registry access honors a replaced Promise method", async () => {
    const registry = makeRegistry([fixture(async () => ({}))]);
    const replacement = vi.fn(async () => [{ name: "replacement", classification: "read" as const }]);
    registry.getTools = replacement;
    expect(await runEdge(registryProgram(registry, "getTools", "crm", BASE))).toEqual([
      { name: "replacement", classification: "read" },
    ]);
    expect(replacement).toHaveBeenCalledTimes(1);
  });

  it.each(["root", "scoped"] as const)(
    "INV-4 INV-8: a wrapped %s Promise method can delegate to its original during native discovery",
    WORKERS,
    async (kind) => {
      const registry = makeRegistry([fixture(async () => ({}))]);
      const view = kind === "root" ? registry : registry.scoped({ connectorIds: ["crm"] });
      const original = view.getTools.bind(view);
      const wrapped = vi
        .spyOn(view, "getTools")
        .mockImplementation((...args: Parameters<RegistryView["getTools"]>) => original(...args));
      const scope = {};
      try {
        const tools = await runEdge(registryProgram(view, "getTools", "crm", BASE, scope));
        expect(tools.map((tool) => tool.name)).toEqual(["run"]);
        expect(wrapped).toHaveBeenCalledOnce();
      } finally {
        wrapped.mockRestore();
        openRequest(scope).close();
      }
    },
  );
});

describe("withDeadlineEffect", () => {
  afterEach(() => vi.useRealTimers());

  it("aborts the operation's signal with the labelled error before interrupting it", WORKERS, async () => {
    vi.useFakeTimers();
    const timeoutError = new Error("search_tools timed out after 50ms");
    const events: string[] = [];
    const running = runEdge(
      withDeadlineEffect(
        (signal) => {
          signal.addEventListener("abort", () => events.push(`abort:${(signal.reason as Error).message}`));
          return Effect.never.pipe(
            Effect.onInterrupt(() => Effect.sync(() => events.push(`interrupt:aborted=${signal.aborted}`))),
          );
        },
        { timeoutMs: 50, timeoutError },
      ),
    ).catch((error) => error);
    await vi.advanceTimersByTimeAsync(50);
    expect(await running).toBe(timeoutError);
    expect(events).toEqual(["abort:search_tools timed out after 50ms", "interrupt:aborted=true"]);
  });

  it("does not start an operation after its caller has already aborted", NODE, async () => {
    const reason = new Error("caller left before dispatch");
    const operation = vi.fn(() => Effect.succeed("dispatched"));
    await expect(
      runEdge(withDeadlineEffect(operation, { signal: AbortSignal.abort(reason), timeoutError: new Error("unused") })),
    ).rejects.toBe(reason);
    expect(operation).not.toHaveBeenCalled();
  });

  it(
    "keeps yielding fibers moving under vitest fake timers, which replace setImmediate",
    { ...NODE, timeout: 5_000 },
    async () => {
      vi.useFakeTimers();
      const yields = Effect.forEach(Array.from({ length: 5_000 }), () => Effect.yieldNow, { discard: true });
      expect(await runEdge(yields.pipe(Effect.as("done")))).toBe("done");
    },
  );

  it("leaves no abort listener on a signal-shaped wrapper once it fires", NODE, async () => {
    const inner = new AbortController();
    const listeners = new Set<EventListenerOrEventListenerObject>();
    const facade = {
      get aborted() {
        return inner.signal.aborted;
      },
      get reason() {
        return inner.signal.reason;
      },
      addEventListener: (_type: string, listener: EventListenerOrEventListenerObject) => {
        listeners.add(listener);
        inner.signal.addEventListener("abort", listener);
      },
      removeEventListener: (_type: string, listener: EventListenerOrEventListenerObject) => {
        listeners.delete(listener);
        inner.signal.removeEventListener("abort", listener);
      },
    } as unknown as AbortSignal;
    const waiting = runEdge(fromSignal(facade)).catch((error) => error);
    await Promise.resolve();
    const reason = new Error("caller left");
    inner.abort(reason);
    expect(await waiting).toBe(reason);
    expect(listeners.size).toBe(0);
  });
});

describe("closeConnectorScope", () => {
  const ctx = {} as ConnectorContext;
  const closingConnector = (closeScope: Connector["closeScope"]): Connector =>
    connectorWith({ id: "scoped", kind: "api", description: "Scoped", ...(closeScope ? { closeScope } : {}) });

  afterEach(() => vi.useRealTimers());

  it("counts cleanup claims per request scope and connector, shared by context copies, each released once", () => {
    const requestScope = {};
    const claimed = { requestScope } as ConnectorContext;
    const copy = { requestScope } as ConnectorContext;
    const otherRequest = { requestScope: {} } as ConnectorContext;
    expect(connectorScopeCleanupClaimed(claimed, "crm")).toBe(false);
    const first = claimConnectorScopeCleanup(claimed, "crm");
    expect(connectorScopeCleanupClaimed(copy, "crm")).toBe(true);
    expect(connectorScopeCleanupClaimed(copy, "mail")).toBe(false);
    expect(connectorScopeCleanupClaimed(otherRequest, "crm")).toBe(false);
    const second = claimConnectorScopeCleanup(copy, "crm");
    first();
    first();
    expect(connectorScopeCleanupClaimed(claimed, "crm")).toBe(true);
    second();
    expect(connectorScopeCleanupClaimed(claimed, "crm")).toBe(false);
    const standalone = {} as ConnectorContext;
    const own = claimConnectorScopeCleanup(standalone, "crm");
    expect(connectorScopeCleanupClaimed(standalone, "crm")).toBe(true);
    expect(connectorScopeCleanupClaimed({} as ConnectorContext, "crm")).toBe(false);
    own();
    expect(connectorScopeCleanupClaimed(standalone, "crm")).toBe(false);
  });

  it("waits up to 100ms for a closing hook, and no longer", async () => {
    vi.useFakeTimers();
    const done = (closing: Promise<void>) => {
      const state = { done: false };
      void closing.then(() => {
        state.done = true;
      });
      return state;
    };
    const quick = done(
      closeConnectorScope(
        closingConnector(() => new Promise<void>((resolve) => setTimeout(resolve, 50))),
        ctx,
      ),
    );
    await vi.advanceTimersByTimeAsync(49);
    expect(quick.done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(quick.done).toBe(true);
    const hung = done(
      closeConnectorScope(
        closingConnector(() => new Promise<void>(() => {})),
        ctx,
      ),
    );
    await vi.advanceTimersByTimeAsync(99);
    expect(hung.done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(hung.done).toBe(true);
  });

  it("bounds the deferred tail of a close that never settles", async () => {
    vi.useFakeTimers();
    const deferred: Array<Promise<unknown>> = [];
    const closing = closeConnectorScope(
      closingConnector(() => new Promise<void>(() => {})),
      ctx,
      (promise) => deferred.push(promise),
    );
    await vi.advanceTimersByTimeAsync(100);
    await closing;
    let tailDone = false;
    void deferred[0]!.then(() => {
      tailDone = true;
    });
    await vi.advanceTimersByTimeAsync(1_899);
    expect(tailDone).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(tailDone).toBe(true);
  });

  it("swallows a throwing hook, a rejecting hook, and a throwing defer", async () => {
    await expect(
      closeConnectorScope(
        closingConnector(() => {
          throw new Error("sync");
        }),
        ctx,
      ),
    ).resolves.toBeUndefined();
    await expect(
      closeConnectorScope(
        closingConnector(() => Promise.reject(new Error("async"))),
        ctx,
        () => {
          throw new Error("defer");
        },
      ),
    ).resolves.toBeUndefined();
    await expect(closeConnectorScope(closingConnector(undefined), ctx)).resolves.toBeUndefined();
  });
});

describe("SharedRead", () => {
  const honoring = () => {
    const signals: AbortSignal[] = [];
    const read = (signal: AbortSignal) =>
      Effect.callback<string, unknown>((resume) => {
        signals.push(signal);
        signal.addEventListener("abort", () => resume(Effect.fail(signal.reason)), { once: true });
      });
    return { signals, read };
  };

  it("lets a reader leave with its own reason while others wait, and cancels the read only with the last", async () => {
    const { signals, read } = honoring();
    const shared = new SharedRead(read);
    const first = new AbortController();
    const second = new AbortController();
    const reads = [runEdge(shared.join(first.signal)), runEdge(shared.join(second.signal))];
    await Promise.resolve();
    first.abort(new Error("first left"));
    await expect(reads[0]).rejects.toThrow("first left");
    expect(signals[0]!.aborted).toBe(false);
    second.abort(new Error("second left"));
    await expect(reads[1]).rejects.toThrow("second left");
    expect(signals[0]!.aborted).toBe(true);
  });

  it("hands the last reader the read's own answer when it finishes despite that reader's abort", async () => {
    const shared = new SharedRead((signal) =>
      Effect.callback<string, unknown>((resume) => {
        signal.addEventListener("abort", () => setTimeout(() => resume(Effect.succeed("finished anyway")), 10), {
          once: true,
        });
      }),
    );
    const reader = new AbortController();
    const reading = runEdge(shared.join(reader.signal));
    await Promise.resolve();
    reader.abort(new Error("reader left"));
    await expect(reading).resolves.toBe("finished anyway");
  });

  it("ends a read for its owner as soon as its last reader cancels it, before the read settles", async () => {
    const ended = vi.fn();
    const shared = new SharedRead(() => Effect.never, ended);
    const reader = new AbortController();
    void runEdge(shared.join(reader.signal)).catch(() => {});
    await Promise.resolve();
    reader.abort(new Error("left"));
    expect(ended).toHaveBeenCalledExactlyOnceWith(false);
  });
});

it("INV-9: a fetch's provider handoff is taken once, so a replay or another call cannot take it again", () => {
  const init: RequestInit = {};
  const request = providerRequest(makeRegistry([]).contextFor("tickets", BASE), false, "Tickets");
  handoffProviderRequest(init, request);
  expect(takeProviderHandoff(init)).toBe(request);
  expect(takeProviderHandoff(init)).toBeUndefined();
});

it("INV-9: only a fetch that records its physical sends may accept a handoff", () => {
  expect(isRecordingFetch(async () => new Response(null))).toBe(false);
  expect(isRecordingFetch(recordingFetch(async () => new Response(null)))).toBe(true);
});

it("INV-9: a reply names the physical request it answered only to the request that owns it", () => {
  const ctx = makeRegistry([]).contextFor("tickets", BASE);
  const [owner, other, replay] = [0, 1, 2].map(() => providerRequest(ctx, false, "Tickets"));
  const reply = new Response(null);
  bindProviderResponse(reply, replay!, owner);
  expect(responseProviderRequest(reply, owner!)).toBe(replay);
  expect(responseProviderRequest(reply, other!)).toBeUndefined();
});

it("INV-9: a boundary's own function gives it standing only when that boundary was the one entered", () => {
  const tickets = api("tickets", { tools: [] });
  const call = openLogicalCall(makeRegistry([]).contextFor("tickets", BASE), tickets, tickets.callTool);
  const refusal = knownProviderFailure(new Error("refused"));
  call.boundaries.push(api("other", { tools: [] }));
  expect(knownCallFailure(call, refusal)).toBe(false);
  call.boundaries[0] = tickets;
  expect(knownCallFailure(call, refusal)).toBe(true);
});
