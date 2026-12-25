import { Router } from "@effect/ui";
import { Effect, Fiber, Layer, ManagedRuntime, Scheduler } from "effect";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { OperatorUiContractV2 } from "../src/operator-ui/contract.js";
import type { UiData } from "../src/operator-ui/model.js";
import {
  credentialTestNotice,
  initialState,
  resetIdentity,
  type OperatorPage,
  type OperatorState,
} from "../src/operator-ui/view.js";
import {
  OperatorController,
  type CandidateHandle,
  type CredentialBody,
  type OAuthStartMode,
  type OperatorControllerShape,
} from "../src/operator-ui/app/services/controller.js";
import { operatorServicesLayer } from "../src/operator-ui/app/services/layer.js";
import { countOperatorAct } from "../src/operator-ui/app/services/acts.js";
import { FocusPendingTarget } from "../src/operator-ui/app/shell/commands.js";
import { issueNavigation, trackNavigation } from "../src/operator-ui/app/shell/navigation.js";
import { OperatorRoute } from "../src/operator-ui/app/shell/routes.js";
import {
  BrowserWindow,
  ClerkClient,
  fetchTransport,
  Transport,
  type TransportShape,
} from "../src/operator-ui/app/services/platform.js";
import { OPERATOR_V2_MAINTAINER, OPERATOR_V2_MEMBER } from "./fixtures/operator-contract-v2.js";

vi.mock("../src/operator-ui/app/config.js", () => ({ schemePinned: false }));

const { OpenFromPalette, ReturnFocusIfLost } = await import("../src/operator-ui/app/shell/controls.js");

const NOW = "2026-10-15T12:00:00.000Z";

const stores: Array<{ forgetBearer(): Promise<void> }> = [];
const runtimes: Array<{ dispose(): Promise<void> }> = [];

const microtasks = new Scheduler.MixedScheduler("sync");
const withMicrotasks = <A>(effect: Effect.Effect<A>) => Effect.provideService(effect, Scheduler.Scheduler, microtasks);

function controllerHarness(controller: OperatorControllerShape) {
  const run = (effect: Effect.Effect<void>) => Effect.runPromise(withMicrotasks(effect));
  return {
    getState: controller.state,
    subscribe: controller.subscribe,
    boot: () => run(controller.boot),
    routeChanged: (path: string) => run(controller.routeChanged(() => path)),
    retryLoad: () => run(controller.retryLoad),
    signOut: () => run(controller.signOut),
    forgetBearer: () => run(controller.forgetBearer),
    setConnectorFilter: (filter: string) => run(controller.setConnectorFilter(filter)),
    loadOperatorContract: () => run(controller.loadOperatorContract),
    refreshConnector: (id: string, quiet?: boolean) => run(controller.refreshConnector(id, quiet)),
    loadActivity: (reset: boolean) => run(controller.loadActivity(reset)),
    loadAccessTokens: () => run(controller.loadAccessTokens),
    startOAuth: (connector: string, mode: OAuthStartMode) => run(controller.startOAuth(connector, mode)),
    disconnectOAuth: (connector: string) => run(controller.disconnectOAuth(connector)),
    saveCredential: (connector: string, body: CredentialBody, verify?: "test" | "skip") =>
      run(controller.saveCredential(connector, body, verify)),
    editedCredential: (connector: string) => run(controller.editedCredential(connector)),
    withdrawUntested: (connector: string) => run(controller.withdrawUntested(connector)),
    holdUntestedCandidate: controller.holdUntestedCandidate,
    untestedMatches: controller.untestedMatches,
    saveHeldCredential: (connector: string, candidate: CandidateHandle, verify: "test" | "skip") =>
      run(controller.saveHeldCredential(connector, candidate, verify)),
    removeCredential: (connector: string) => run(controller.removeCredential(connector)),
    testCredential: (connector: string) => run(controller.testCredential(connector)),
    rotateAgentToken: (name: string) => run(controller.rotateAgentToken(name)),
    revokeAgentToken: (name: string) => run(controller.revokeAgentToken(name)),
    confirmTokenAction: () => run(controller.confirmTokenAction),
    cancelTokenAction: (returnFocusTo?: string) => run(controller.cancelTokenAction(returnFocusTo)),
    dismissCreatedToken: () => run(controller.dismissCreatedToken),
    closeForRecovery: () => run(controller.closeForRecovery),
    issuedTokenHandle: controller.issuedTokenHandle,
    issuedToken: controller.issuedToken,
  };
}

const BASE = "https://deployment.example";
const CONFIG = "/ui/api/config?live=cached";

type ConfigConnector = { id: string; title?: string };
type LiveConnector = { id: string; status: string; [key: string]: unknown };

function v2(config: ConfigConnector[], live: LiveConnector[] = []): OperatorUiContractV2 {
  const base = structuredClone(OPERATOR_V2_MAINTAINER) as OperatorUiContractV2;
  return {
    ...base,
    config: {
      ...base.config!,
      connectors: config as NonNullable<OperatorUiContractV2["config"]>["connectors"],
    },
    live: {
      ...base.live,
      connectors: live.map((row) => ({
        tools: [],
        catalogAgeMs: null,
        lastCall: null,
        ...row,
      })) as never,
    },
    matrix: [],
  };
}

function contract(role: "maintainer" | "member"): Response {
  return Response.json(role === "maintainer" ? v2([]) : (structuredClone(OPERATOR_V2_MEMBER) as OperatorUiContractV2));
}

const PAGE_CONSTANTS = {
  MCP_URL: `${BASE}/mcp`,
  INITIAL_PAGE: "connections",
  HOME_URL: `${BASE}/`,
  TITLE_SUFFIX: " · Connecta",
  PRODUCT_NAME: "Connecta",
  PRODUCT_DESCRIPTION: "One MCP endpoint.",
};

interface FakeSession {
  id: string;
  getToken(): Promise<string>;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

function uiData(identity: string): UiData {
  return {
    serverInfo: { name: identity, version: "host" },
    connectaVersion: "package",
    connectors: [],
    activityEnabled: true,
    credentialManagement: "available",
    oauthManagement: true,
  };
}

async function loadStore(
  session: FakeSession,
  browserAuth: Record<string, unknown> = {
    kind: "clerk",
    publishableKey: "pk_test_fake",
  },
  page = "connections",
) {
  const fetchMock = vi.fn();
  const windowListeners = new Map<string, () => void>();
  let clerkListener: ((resources: { session?: FakeSession | null }) => void) | undefined;
  const clerk = {
    user: { id: "user_a" },
    session,
    load: vi.fn(async () => {}),
    addListener: (listener: typeof clerkListener) => {
      clerkListener = listener;
    },
    redirectToSignIn: vi.fn(),
    signOut: vi.fn(async () => {}),
  };
  const window = {
    location: {
      href: `${BASE}/`,
      pathname: "/connectors",
      assign: vi.fn(),
      reload: vi.fn(),
    },
    Clerk: clerk,
    addEventListener: (name: string, listener: () => void) => {
      windowListeners.set(name, listener);
    },
    confirm: () => true,
  };
  vi.stubGlobal("window", window);
  vi.stubGlobal("localStorage", {
    getItem: () => null,
    setItem: () => {},
    removeItem: () => {},
  });
  let summary: UiData | undefined;
  let declared: string[] | undefined;
  const paths: string[] = [];
  const storedReads: string[] = [];
  const configMock = vi.fn(async (_path: string, _init: RequestInit) =>
    Response.json(v2((declared ?? summary?.connectors.map(({ id }) => id) ?? []).map((id) => ({ id })))),
  );
  vi.stubGlobal("fetch", async (requested: string, init: RequestInit) => {
    const path = requested.replace(/\?observation=stored$/, "");
    if (path !== requested) storedReads.push(path);
    paths.push(path);
    if (path.startsWith("/ui/api/config")) return configMock(path, init);
    let response = (await (path === requested ? fetchMock(path, init) : fetchMock(path, init, requested))) as
      | Response
      | undefined;
    if (response?.ok && (path === "/ui/data" || path.startsWith("/ui/connectors/"))) {
      try {
        response = Response.json({ viewerKey: "opaque-viewer", ...((await response.clone().json()) as object) });
      } catch {}
    }
    if (path === "/ui/data" && response?.ok) {
      try {
        summary = (await response.clone().json()) as UiData;
      } catch {}
    }
    return response;
  });
  let beforeDispatch: ((path: string) => void) | undefined;
  const transport: TransportShape = {
    fetch: (path, init, dispatch) =>
      Effect.andThen(
        Effect.sync(() => beforeDispatch?.(path)),
        fetchTransport.fetch(path, init, dispatch),
      ),
  };
  const runtime = ManagedRuntime.make(
    operatorServicesLayer(
      {
        auth: browserAuth as { kind: string },
        initialPage: page as OperatorPage,
        productName: PAGE_CONSTANTS.PRODUCT_NAME,
        tokenKey: "connecta:token",
      },
      Layer.mergeAll(ClerkClient.layer, BrowserWindow.layer, Layer.succeed(Transport, transport)),
    ),
  );
  const controller = runtime.runSync(OperatorController.useSync((service) => service));
  const store = controllerHarness(controller);
  windowListeners.set("focus", () => void Effect.runFork(withMicrotasks(controller.returnedToTab)));
  stores.push(store);
  runtimes.push(runtime);
  return {
    store,
    controller,
    clerk,
    fetchMock,
    configMock,
    paths,
    storedReads,
    windowListeners,
    window,
    declare(ids: string[]) {
      declared = ids;
    },
    beforeDispatch(hook: ((path: string) => void) | undefined) {
      beforeDispatch = hook;
    },
    changeSession(next: FakeSession | null) {
      clerk.session = next as FakeSession;
      clerkListener?.({ session: next });
    },
  };
}

async function bootMaintainer(loaded: Awaited<ReturnType<typeof loadStore>>, identity = "operator") {
  loaded.fetchMock.mockResolvedValueOnce(Response.json(uiData(identity)));
  await loaded.store.boot();
  expect(loaded.store.getState()).toMatchObject({
    session: "ready",
    role: "maintainer",
  });
  loaded.fetchMock.mockClear();
  loaded.configMock.mockClear();
  loaded.paths.length = 0;
}

function bearerOf(fetchMock: ReturnType<typeof vi.fn>, index: number): unknown {
  const init = fetchMock.mock.calls[index]?.[1] as { headers?: Record<string, string> } | undefined;
  return init?.headers?.Authorization;
}

afterEach(async () => {
  for (const store of stores.splice(0)) await store.forgetBearer();
  for (const runtime of runtimes.splice(0)) await runtime.dispose();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("operator store identity wiring", () => {
  it("clears and refetches identity state when Clerk reports a new session", async () => {
    const sessionA: FakeSession = {
      id: "sess_a",
      getToken: async () => "token-a",
    };
    const { store, fetchMock, configMock, paths, changeSession } = await loadStore(sessionA);

    fetchMock.mockResolvedValueOnce(Response.json(uiData("identity-a")));
    await store.boot();
    expect(paths).toEqual([CONFIG, "/ui/data"]);
    expect(store.getState().session).toBe("ready");
    expect(store.getState().data?.serverInfo.name).toBe("identity-a");
    expect(bearerOf(fetchMock, 0)).toBe("Bearer token-a");
    expect(bearerOf(configMock, 0)).toBe("Bearer token-a");

    fetchMock.mockResolvedValueOnce(
      Response.json({
        events: [
          {
            occurredAt: "2026-07-30T12:00:00.000Z",
            connectorId: "identity-a",
            toolName: "read",
            address: "identity-a.read",
            source: "call_tool",
            outcome: "success",
            durationMs: 2,
            attempts: 1,
          },
        ],
      }),
    );
    await store.loadActivity(true);
    store.setConnectorFilter("identity-a");
    expect(store.getState().activityEvents).toHaveLength(1);

    const second = deferred<Response>();
    fetchMock.mockImplementationOnce(() => second.promise);
    const before = store.getState().generation;
    changeSession({ id: "sess_b", getToken: async () => "token-b" });

    const gated = store.getState();
    expect(gated.generation).toBe(before + 1);
    expect(gated.session).toBe("gated");
    expect(gated.data).toBeNull();
    expect(gated.activityEvents).toEqual([]);
    expect(gated.connectorFilter).toBe("");
    expect(gated.activityPhase).toBe("idle");
    expect(gated.credentialNotice).toBeNull();
    expect(gated.oauthNotice).toBeNull();
    expect(JSON.stringify(gated)).not.toContain("identity-a");

    second.resolve(Response.json(uiData("identity-b")));
    await vi.waitFor(() => {
      expect(store.getState().session).toBe("ready");
      expect(store.getState().data?.serverInfo.name).toBe("identity-b");
    });
    expect(bearerOf(fetchMock, fetchMock.mock.calls.length - 1)).toBe("Bearer token-b");
    expect(bearerOf(configMock, configMock.mock.calls.length - 1)).toBe("Bearer token-b");
    expect(paths.slice(-2)).toEqual([CONFIG, "/ui/data"]);
  });

  it("drops a response the previous identity asked for", async () => {
    const sessionA: FakeSession = {
      id: "sess_a",
      getToken: async () => "token-a",
    };
    const { store, fetchMock, configMock, changeSession } = await loadStore(sessionA);

    fetchMock.mockResolvedValueOnce(Response.json(uiData("identity-a")));
    await store.boot();

    const slow = deferred<Response>();
    fetchMock.mockImplementationOnce(() => slow.promise);
    const inFlight = store.loadActivity(true);
    await vi.waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(expect.stringMatching(/^\/ui\/api\/activity\?/), expect.anything()),
    );

    configMock.mockImplementationOnce(() => new Promise<Response>(() => {}));
    changeSession({ id: "sess_b", getToken: async () => "token-b" });

    slow.resolve(Response.json({ events: [{ connectorId: "identity-a client" }] }));
    await inFlight;

    expect(store.getState()).toMatchObject({ activityEvents: [], activityPhase: "idle", activityNotice: null });
    expect(JSON.stringify(store.getState())).not.toContain("identity-a client");
  });

  it("finishes an activity read whose caller was interrupted, so the collection never stays loading", async () => {
    const loaded = await loadStore({ id: "sess_a", getToken: async () => "token-a" });
    await bootMaintainer(loaded);
    const slow = deferred<Response>();
    loaded.fetchMock.mockImplementationOnce(() => slow.promise);
    const caller = Effect.runFork(withMicrotasks(loaded.controller.loadActivity(true)));
    await vi.waitFor(() =>
      expect(loaded.fetchMock).toHaveBeenCalledWith(expect.stringMatching(/^\/ui\/api\/activity\?/), expect.anything()),
    );
    expect(loaded.store.getState().activityPhase).toBe("loading");
    await Effect.runPromise(Fiber.interrupt(caller));
    slow.resolve(Response.json({ events: [{ connectorId: "crm" }] }));
    await vi.waitFor(() =>
      expect(loaded.store.getState()).toMatchObject({
        activityPhase: "ready",
        activityEvents: [{ connectorId: "crm" }],
      }),
    );
  });

  it("gates without a session and never asks for operator data", async () => {
    const { store, fetchMock, paths } = await loadStore({
      id: "sess_a",
      getToken: async () => "",
    });
    await store.boot();
    expect(store.getState().session).toBe("gated");
    expect(store.getState().data).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(paths).toEqual([]);
  });

  it.each(["loadOperatorContract", "retryLoad"] as const)(
    "partitions pending observations when Access changes between maintainers via %s (#1150)",
    async (reload) => {
      const { store, fetchMock, configMock } = await loadStore(
        { id: "unused", getToken: async () => "unused" },
        { kind: "cloudflare-access" },
      );
      let viewer = "opaque-alice";
      const admission = () => ({ ...v2([{ id: "notes" }]), you: { interactive: true, viewerKey: viewer } });
      const detail = (viewerKey: string, status: string) => ({
        id: "notes",
        viewerKey,
        status,
        toolCount: status === "ok" ? 1 : 0,
        tools: status === "ok" ? [{ name: "alice_only", address: "notes.alice_only", safety: "runs_in_programs" }] : [],
        overlay: { id: "notes", status, tools: [], catalogAgeMs: null, lastCall: null },
      });
      configMock.mockImplementation(async () => Response.json(admission()));
      const aliceAnsweringDespiteAbort = deferred<Response>();
      let pending = false;
      let aliceSignal: AbortSignal | undefined;
      const probes: string[] = [];
      fetchMock.mockImplementation(async (path: string, init: RequestInit) => {
        if (path === "/ui/data")
          return Response.json({
            ...uiData(viewer),
            viewerKey: viewer,
            connectors: [{ id: "notes", status: "loading", tools: [], toolCount: 0 }],
          });
        probes.push(viewer);
        if (viewer === "opaque-alice" && pending) {
          aliceSignal = init.signal as AbortSignal;
          return aliceAnsweringDespiteAbort.promise;
        }
        return Response.json(detail(viewer, viewer === "opaque-alice" ? "ok" : "auth_required"));
      });
      await store.boot();
      await vi.waitFor(() => expect(store.getState().data?.connectors[0]?.status).toBe("ok"));
      const generation = store.getState().generation;
      pending = true;
      const oldRead = store.refreshConnector("notes");
      await vi.waitFor(() => expect(probes).toHaveLength(2));
      viewer = "opaque-bob";
      const retained: string[] = [];
      const unsubscribe = store.subscribe(() => {
        if (store.getState().contract?.you.viewerKey === "opaque-bob")
          retained.push(JSON.stringify(store.getState().data));
      });
      const refresh = store[reload]();
      await vi.waitFor(() => expect(store.getState().contract?.you).toMatchObject({ viewerKey: viewer }));
      aliceAnsweringDespiteAbort.resolve(Response.json(detail("opaque-alice", "ok")));
      await Promise.all([oldRead, refresh]);
      await vi.waitFor(() => expect(store.getState().data?.connectors[0]?.status).toBe("auth_required"));
      unsubscribe();
      expect(retained.every((value) => !value.includes("alice_only"))).toBe(true);
      expect(aliceSignal?.aborted).toBe(true);
      expect(store.getState().generation).toBeGreaterThan(generation);
      expect(probes).toEqual(["opaque-alice", "opaque-alice", "opaque-bob"]);
      expect(JSON.stringify(store.getState())).not.toContain("alice_only");
      expect(store.getState().contract?.live.connectors[0]?.status).toBe("auth_required");
    },
  );

  it("readmits Access when a detail belongs to a different viewer than admission", async () => {
    const { store, configMock, fetchMock } = await loadStore(
      { id: "unused", getToken: async () => "unused" },
      { kind: "cloudflare-access" },
    );
    let viewerKey = "opaque-alice";
    configMock.mockImplementation(async () =>
      Response.json({
        ...v2([{ id: "notes" }]),
        you: { interactive: true, viewerKey },
      }),
    );
    fetchMock.mockImplementation(async (path: string) =>
      Response.json(
        path === "/ui/data"
          ? {
              ...uiData(viewerKey),
              viewerKey,
              connectors: [{ id: "notes", status: "loading", toolCount: 0, tools: [] }],
            }
          : { viewerKey, id: "notes", status: "ok", toolCount: 0, tools: [] },
      ),
    );
    await store.boot();
    await vi.waitFor(() => expect(store.getState().data?.connectors[0]?.status).toBe("ok"));
    const generation = store.getState().generation;
    viewerKey = "opaque-bob";
    await store.refreshConnector("notes");
    await vi.waitFor(() => expect(store.getState().contract?.you.viewerKey).toBe(viewerKey));
    expect(store.getState().generation).toBeGreaterThan(generation);
    expect(configMock).toHaveBeenCalledTimes(2);
    await vi.waitFor(() => expect(store.getState().data?.connectors[0]?.viewerKey).toBe(viewerKey));
  });

  it("uses the same-origin Access session without a browser-readable token", async () => {
    const loaded = await loadStore({ id: "unused", getToken: async () => "unused" }, { kind: "cloudflare-access" });
    loaded.fetchMock.mockResolvedValueOnce(Response.json(uiData("access-user")));

    await loaded.store.boot();

    expect(loaded.store.getState().session).toBe("ready");
    expect(loaded.clerk.load).not.toHaveBeenCalled();
    expect(loaded.paths).toEqual([CONFIG, "/ui/data"]);
    expect(loaded.configMock.mock.calls[0]?.[1]).toMatchObject({ headers: {}, credentials: "same-origin" });
    expect(loaded.fetchMock).toHaveBeenCalledWith("/ui/data", {
      signal: expect.any(AbortSignal),
      headers: {},
      credentials: "same-origin",
    });
  });

  it("INV-4: an identity change replaces every field but the route's and the focus counter, so nothing of the old identity stays on screen", () => {
    const initial = initialState("connections");
    const previous = Object.fromEntries(
      Object.keys(initial).map((key) => [key, `identity-a ${key}`]),
    ) as unknown as OperatorState;
    const reset = resetIdentity({ ...previous, generation: 4 });
    expect(Object.keys(reset).sort()).toEqual(Object.keys(initial).sort());
    expect(
      Object.entries(reset)
        .filter(([, value]) => JSON.stringify(value).includes("identity-a"))
        .map(([key]) => key)
        .sort(),
    ).toEqual(["detailConnector", "focusRequestId", "page"]);
    expect(reset).toMatchObject({ generation: 5, session: "gated", data: null, contract: null, role: null });
  });
});

describe("operator store action notices", () => {
  it("never puts a route's words in an OAuth or credential Test notice", async () => {
    const SECRET = "sk_live_store_leak";
    const { store, fetchMock, declare } = await loadStore({
      id: "sess_a",
      getToken: async () => "token-a",
    });
    declare(["svc"]);
    fetchMock.mockResolvedValueOnce(Response.json(uiData("identity-a")));
    await store.boot();

    let answer: () => Response = () => Response.json({});
    fetchMock.mockImplementation(async (path: string) =>
      path.startsWith("/ui/connectors/") ? Response.json({ error: "unknown connector" }, { status: 404 }) : answer(),
    );
    const land = async (
      act: () => Promise<void>,
      respond: () => Response,
      notice: "oauthNotice" | "credentialNotice",
    ) => {
      answer = respond;
      await act();
      return store.getState()[notice];
    };

    expect(
      await land(
        () => store.startOAuth("svc", "restart"),
        () => Response.json({ error: `token ${SECRET}` }, { status: 502 }),
        "oauthNotice",
      ),
    ).toMatchObject({
      tone: "error",
      message: expect.stringContaining("Authorization couldn't start."),
      fix: { kind: "oauth_action_failed", connectorId: "svc" },
    });
    expect(
      await land(
        () => store.disconnectOAuth("svc"),
        () => Response.json({ error: SECRET }, { status: 400 }),
        "oauthNotice",
      ),
    ).toMatchObject({
      tone: "error",
      message: expect.stringContaining("Disconnect failed."),
    });
    expect(
      await land(
        () => store.startOAuth("svc", "continue"),
        () =>
          Response.json({
            state: "auth_required",
            authorizationUrl: "https://provider.test/authorize",
            message: SECRET,
          }),
        "oauthNotice",
      ),
    ).toEqual({
      tone: "info",
      message: "The new tab was blocked. Open the link here.",
    });
    expect(store.getState().oauthBlocked).toBe("svc");
    expect(
      await land(
        () => store.testCredential("svc"),
        () => Response.json({ ok: false, message: SECRET }),
        "credentialNotice",
      ),
    ).toMatchObject({
      tone: "error",
      message: expect.stringContaining("Credential test failed"),
      fix: { kind: "credential_test_failed" },
    });
    expect(
      await land(
        () => store.testCredential("svc"),
        () => Response.json({ error: SECRET }, { status: 502 }),
        "credentialNotice",
      ),
    ).toMatchObject({
      tone: "error",
      message: "The credential test couldn't run.",
    });
    expect(
      await land(
        () => store.testCredential("svc"),
        () => Response.json({ error: SECRET, problem: "credential_mismatch" }, { status: 409 }),
        "credentialNotice",
      ),
    ).toMatchObject({ tone: "error", fix: { kind: "credential_mismatch" } });
    expect(
      await land(
        () => store.saveCredential("svc", { value: "x" }),
        () => Response.json({ error: `vault said ${SECRET}` }, { status: 400 }),
        "credentialNotice",
      ),
    ).toMatchObject({
      tone: "error",
      message: expect.stringContaining("Not saved."),
    });
    expect(
      await land(
        () => store.testCredential("svc"),
        () => Response.json({ error: SECRET }, { status: 403 }),
        "credentialNotice",
      ),
    ).toMatchObject({
      message: "You can't change this connection's authentication.",
    });
    expect(store.getState().session).toBe("ready");
    expect(store.getState().credentialNoticeFor).toBe("svc");

    expect(JSON.stringify(store.getState())).not.toContain(SECRET);
  });

  it("answers a refused credential save or removal by its status, never with the route's error or an unknown problem", async () => {
    const SECRET = "sk_live_refusal_leak";
    const { store, fetchMock, declare } = await loadStore({ id: "sess_a", getToken: async () => "token-a" });
    declare(["svc"]);
    fetchMock.mockResolvedValueOnce(Response.json(uiData("identity-a")));
    await store.boot();
    const refused = async (act: () => Promise<void>, status: number, body: Record<string, unknown>) => {
      fetchMock.mockImplementation(async (path: string) =>
        path.startsWith("/ui/connectors/")
          ? Response.json({ error: "unknown connector" }, { status: 404 })
          : Response.json(body, { status }),
      );
      await act();
      return store.getState().credentialNotice;
    };
    const save = () => store.saveCredential("svc", { value: "x" });
    expect(await refused(save, 400, { error: `vault said ${SECRET}` })).toEqual({
      tone: "error",
      message: "Not saved. A value is empty or in the wrong format.",
    });
    expect(await refused(save, 400, { error: SECRET, problem: SECRET })).toEqual({
      tone: "error",
      message: "Not saved. A value is empty or in the wrong format.",
    });
    expect(await refused(() => store.removeCredential("svc"), 400, { error: SECRET, problem: SECRET })).toEqual({
      tone: "error",
      message: "Not removed. Refresh and try again.",
    });
    expect(await refused(save, 500, { error: SECRET, problem: SECRET })).toEqual({
      tone: "error",
      message: "Not saved. Try again, or check the deployment log.",
    });
    expect(await refused(() => store.removeCredential("svc"), 500, { error: SECRET, problem: SECRET })).toEqual({
      tone: "error",
      message: "Not removed. Try again, or check the deployment log.",
    });
    expect(JSON.stringify(store.getState())).not.toContain(SECRET);
  });

  it("reads a credential Test's failure class from a closed set, so an unknown one says the test failed", () => {
    const failed = { tone: "error", message: "Credential test failed. The deployment log has the reason." };
    for (const failure of ["exploded", "toString", "constructor", 42])
      expect(credentialTestNotice("svc", { ok: false, failure })).toEqual({
        ...failed,
        fix: { kind: "credential_test_failed", connectorId: "svc" },
      });
    expect(credentialTestNotice("svc", { ok: false, failure: "scope" }).message).toContain("lacks a permission");
  });
});

describe("operator admission gate", () => {
  it("INV-4: the contract's private 404 is signed in without access, and asks for nothing else", async () => {
    const { store, fetchMock, configMock, paths, windowListeners } = await loadStore({
      id: "sess_a",
      getToken: async () => "token-a",
    });
    configMock.mockImplementation(async () => Response.json({ error: "Not found" }, { status: 404 }));
    await store.boot();
    expect(store.getState()).toMatchObject({ session: "denied", role: null, contract: null, data: null });
    vi.useFakeTimers();
    windowListeners.get("focus")?.();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(paths).toEqual([CONFIG]);
  });
});

describe("managed token secret lifetime", () => {
  it("drops an issued secret when the requesting identity changes", async () => {
    const { store, fetchMock, changeSession } = await loadStore({
      id: "a",
      getToken: async () => "a",
    });
    fetchMock.mockResolvedValueOnce(Response.json(uiData("a")));
    await store.boot();
    fetchMock.mockResolvedValueOnce(
      Response.json({ agents: [{ name: "desktop", state: "none", revision: "desktopNoneRevision000" }] }),
    );
    await store.loadAccessTokens();
    const slow = deferred<Response>();
    fetchMock.mockImplementationOnce(() => slow.promise);
    const pending = store.rotateAgentToken("desktop");
    await vi.waitFor(() =>
      expect(fetchMock).toHaveBeenLastCalledWith(
        "/ui/access-tokens/desktop",
        expect.objectContaining({ method: "POST" }),
      ),
    );
    fetchMock.mockImplementationOnce(() => new Promise<Response>(() => {}));
    changeSession({ id: "b", getToken: async () => "b" });
    slow.resolve(
      Response.json({
        token: "cta_disposable-secret",
        agent: { name: "desktop", state: "issued", issuedAt: NOW },
      }),
    );
    await pending;
    expect(store.getState().createdToken).toBeNull();
    expect(JSON.stringify(store.getState())).not.toContain("cta_disposable-secret");
  });
});

describe("operator collection ordering", () => {
  const none = (name: string) => ({ name, state: "none" as const, revision: `${name}-none` });
  const issued = (name: string) => ({ name, state: "issued" as const, issuedAt: NOW, revision: `${name}-issued` });

  it("forgets an issued token's handle once the reveal leaves, so a later reveal never reuses it", async () => {
    const loaded = await loadStore({ id: "session", getToken: async () => "token" }, undefined, "tokens");
    const { store, fetchMock } = loaded;
    await bootMaintainer(loaded);
    fetchMock.mockResolvedValueOnce(Response.json({ agents: [none("simon")] }));
    await store.loadAccessTokens();
    fetchMock.mockResolvedValueOnce(Response.json({ token: "cta_twice", agent: issued("simon") }));
    await store.rotateAgentToken("simon");
    const first = store.issuedTokenHandle()!;
    expect(store.issuedToken(first)).toBe("cta_twice");
    await store.routeChanged("/connectors");
    expect(store.getState().createdToken).toBeNull();
    await store.routeChanged("/tokens");
    fetchMock.mockResolvedValueOnce(Response.json({ agents: [none("simon")] }));
    await store.loadAccessTokens();
    fetchMock.mockResolvedValueOnce(Response.json({ token: "cta_twice", agent: issued("simon") }));
    await store.rotateAgentToken("simon");
    const second = store.issuedTokenHandle()!;
    expect(second).not.toBe(first);
    expect(store.issuedToken(first)).toBeNull();
    expect(store.issuedToken(second)).toBe("cta_twice");
  });

  it("refuses an issuance response for another agent and reveals nothing", async () => {
    const loaded = await loadStore({
      id: "session",
      getToken: async () => "token",
    });
    const { store, fetchMock } = loaded;
    await bootMaintainer(loaded);
    fetchMock.mockResolvedValueOnce(Response.json({ agents: [none("simon")] }));
    await store.loadAccessTokens();
    fetchMock.mockResolvedValueOnce(Response.json({ token: "cta_misrouted", agent: issued("ci") }));
    await store.rotateAgentToken("simon");
    expect(store.getState().createdToken).toBeNull();
    expect(store.getState().tokenNotice?.tone).toBe("error");
    expect(store.getState().tokens).toEqual([none("simon")]);
  });

  it("shows an unknown revocation as a failure and sends nothing more", async () => {
    const loaded = await loadStore({ id: "session", getToken: async () => "token" });
    const { store, fetchMock } = loaded;
    await bootMaintainer(loaded);
    fetchMock.mockResolvedValueOnce(Response.json({ agents: [issued("simon")] }));
    await store.loadAccessTokens();
    const before = fetchMock.mock.calls.length;
    fetchMock.mockResolvedValueOnce(
      Response.json({ error: "Revocation outcome unknown; revoke again" }, { status: 503 }),
    );
    await store.revokeAgentToken("simon");
    await store.confirmTokenAction();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fetchMock.mock.calls.length - before).toBe(1);
    expect(store.getState().tokenNotice?.message).toBe("Revoke result unknown for simon. Revoke again to be sure.");
    expect(store.getState().tokens).toEqual([issued("simon")]);
  });
});

describe("operator focus requests", () => {
  it("an earlier render's command for the same heading neither spends nor clears a newer request", async () => {
    const loaded = await loadStore({ id: "sess_a", getToken: async () => "token-a" });
    const { store, controller, fetchMock } = loaded;
    await bootMaintainer(loaded);
    const mounted = new Map<string, { focus: () => void; closest: () => null }>();
    const focused: string[] = [];
    vi.stubGlobal("document", {
      body: {},
      activeElement: null,
      getElementById: (id: string) => mounted.get(id) ?? null,
    });
    const mount = (id: string) => mounted.set(id, { focus: () => void focused.push(id), closest: () => null });
    const focusPendingTarget = (request: number, owner = "connectors") =>
      Effect.runPromise(
        Effect.gen(function* () {
          const command = yield* FocusPendingTarget;
          return yield* command({ request, owner });
        }).pipe(
          Effect.provide(FocusPendingTarget.layer),
          Effect.provideService(OperatorController, controller),
        ) as Effect.Effect<unknown>,
      );

    fetchMock.mockResolvedValue(Response.json(uiData("operator")));
    await store.routeChanged("/endpoints");
    await store.routeChanged("/connectors");
    const first = store.getState().focusRequestId;
    await store.routeChanged("/connectors/github");
    mount("connectorHeading-github");
    await store.routeChanged("/connectors");
    const back = store.getState().focusRequestId;
    expect(store.getState()).toMatchObject({ pendingFocus: "connectionsHeading" });
    expect(back).not.toBe(first);

    await focusPendingTarget(first);
    expect(focused).toEqual([]);
    expect(store.getState()).toMatchObject({ pendingFocus: "connectionsHeading", focusRequestId: back });

    mounted.clear();
    mount("connectionsHeading");
    await focusPendingTarget(back);
    expect(focused).toEqual(["connectionsHeading"]);
    expect(store.getState()).toMatchObject({ pendingFocus: null, focusIfLost: null });
  });

  it("moving from one connector's detail to another's requests the new heading, which the outgoing render cannot take", async () => {
    const loaded = await loadStore({ id: "sess_a", getToken: async () => "token-a" });
    const { store, controller, fetchMock } = loaded;
    await bootMaintainer(loaded);
    const mounted = new Map<string, { focus: () => void; closest: () => null }>();
    const focused: string[] = [];
    vi.stubGlobal("document", {
      body: {},
      activeElement: null,
      getElementById: (id: string) => mounted.get(id) ?? null,
    });
    const mount = (id: string) => mounted.set(id, { focus: () => void focused.push(id), closest: () => null });
    const focusPendingTarget = (request: number) =>
      Effect.runPromise(
        Effect.gen(function* () {
          const command = yield* FocusPendingTarget;
          return yield* command({ request, owner: "connector" });
        }).pipe(
          Effect.provide(FocusPendingTarget.layer),
          Effect.provideService(OperatorController, controller),
        ) as Effect.Effect<unknown>,
      );

    fetchMock.mockResolvedValue(Response.json(uiData("operator")));
    await store.routeChanged("/connectors/github");
    expect(store.getState()).toMatchObject({ pendingFocus: "connectorHeading-github" });
    mount("connectorHeading-github");
    await focusPendingTarget(store.getState().focusRequestId);
    expect(focused).toEqual(["connectorHeading-github"]);

    await store.routeChanged("/connectors/linear");
    const request = store.getState().focusRequestId;
    expect(store.getState()).toMatchObject({ pendingFocus: "connectorHeading-linear" });
    await focusPendingTarget(request);
    expect(focused).toEqual(["connectorHeading-github"]);
    expect(store.getState()).toMatchObject({ pendingFocus: "connectorHeading-linear", focusRequestId: request });

    mounted.clear();
    mount("connectorHeading-linear");
    await focusPendingTarget(request);
    expect(focused).toEqual(["connectorHeading-github", "connectorHeading-linear"]);
    expect(store.getState()).toMatchObject({ pendingFocus: null, focusIfLost: null });

    await store.routeChanged("/connectors/linear");
    await store.routeChanged("/connectors/linear");
    expect(store.getState()).toMatchObject({ pendingFocus: null, focusRequestId: request });
    await store.routeChanged("/connectors/github");
    expect(store.getState()).toMatchObject({ pendingFocus: "connectorHeading-github" });
  });

  it("defers a heading that has not mounted, then discards it once a view without it replaces that page", async () => {
    const loaded = await loadStore({ id: "sess_a", getToken: async () => "token-a" });
    const { store, controller, fetchMock } = loaded;
    await bootMaintainer(loaded);
    vi.stubGlobal("document", { body: {}, activeElement: null, getElementById: () => null });
    const focusPendingTarget = (request: number, owner: string) =>
      Effect.runPromise(
        Effect.gen(function* () {
          const command = yield* FocusPendingTarget;
          return yield* command({ request, owner });
        }).pipe(
          Effect.provide(FocusPendingTarget.layer),
          Effect.provideService(OperatorController, controller),
        ) as Effect.Effect<unknown>,
      );
    fetchMock.mockResolvedValue(Response.json(uiData("operator")));
    await store.routeChanged("/endpoints");
    const request = store.getState().focusRequestId;

    await focusPendingTarget(request, "endpoints");
    expect(store.getState()).toMatchObject({ pendingFocus: "endpointsHeading", focusRequestId: request });
    await focusPendingTarget(request, "endpoints");
    expect(store.getState()).toMatchObject({ pendingFocus: "endpointsHeading", focusRequestId: request });

    await focusPendingTarget(request, "member");
    expect(store.getState()).toMatchObject({ pendingFocus: null, focusIfLost: null });
  });
});

describe("a navigation's heading request (#1540)", () => {
  const press = () => countOperatorAct(true);
  const moveFocus = () => countOperatorAct(false);

  class FakeElement {
    isConnected = true;
    inert = false;
    constructor(
      readonly id: string,
      private readonly onFocus: (element: FakeElement) => void,
    ) {}
    focus() {
      this.onFocus(this);
    }
    closest(selector: string) {
      return selector === "[inert]" && this.inert ? this : null;
    }
  }

  async function navigationHarness() {
    const loaded = await loadStore({ id: "sess_a", getToken: async () => "token-a" });
    await bootMaintainer(loaded);
    loaded.fetchMock.mockResolvedValue(Response.json(uiData("operator")));
    const mounted = new Map<string, FakeElement>();
    const focused: string[] = [];
    const body = {};
    const dom = { body, activeElement: body as unknown, getElementById: (id: string) => mounted.get(id) ?? null };
    vi.stubGlobal("document", dom);
    const frames: Array<() => void> = [];
    vi.stubGlobal("requestAnimationFrame", (callback: () => void) => void frames.push(callback));
    const element = (id: string) =>
      new FakeElement(id, (target) => {
        focused.push(target.id);
        dom.activeElement = target;
      });
    const mount = (id: string) => {
      const created = element(id);
      mounted.set(id, created);
      return created;
    };
    const unmount = (id: string) => {
      const removed = mounted.get(id);
      if (removed !== undefined) removed.isConnected = false;
      mounted.delete(id);
    };
    const focusOn = (target: FakeElement | null) => void (dom.activeElement = target ?? body);
    let popped = () => {};
    const browser = {
      history: { pushState() {}, replaceState() {} } as Pick<History, "pushState" | "replaceState">,
      addEventListener: (_type: "popstate", listener: () => void) => void (popped = listener),
    };
    trackNavigation(browser);
    const memory = Router.memoryHistory("/endpoints");
    const history: Router.History = {
      ...memory,
      push: (next, state) => {
        browser.history.pushState(null, "", next);
        memory.push(next, state);
      },
      replace: (next, state) => {
        browser.history.replaceState(null, "", next);
        memory.replace(next, state);
      },
      go: (delta) => {
        memory.go(delta);
        popped();
      },
    };
    const runtime = ManagedRuntime.make(
      Layer.mergeAll(OpenFromPalette.layer, ReturnFocusIfLost.layer).pipe(
        Layer.provideMerge(Router.memory({ routes: OperatorRoute, url: "/endpoints", history })),
        Layer.provideMerge(Layer.succeed(OperatorController, loaded.controller)),
      ),
    );
    runtimes.push(runtime);
    const { open, close } = await runtime.runPromise(
      Effect.gen(function* () {
        return { open: yield* OpenFromPalette, close: yield* ReturnFocusIfLost };
      }),
    );
    const pick = (href: string, returnTo: string | null = null) => {
      const issuedAt = issueNavigation();
      return () => runtime.runPromise(open({ href, issuedAt, returnTo }) as Effect.Effect<unknown>);
    };
    const closeDialog = (fallback: string) =>
      runtime.runPromise(close({ dialog: "searchDialog", fallback }) as Effect.Effect<unknown>);
    const flushFrames = async () => {
      for (let round = 0; round < 4; round++) {
        await new Promise((resolve) => setTimeout(resolve, 0));
        for (const frame of frames.splice(0)) frame();
      }
    };
    const land = () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const command = yield* FocusPendingTarget;
          return yield* command({ request: loaded.store.getState().focusRequestId, owner: "page" });
        }).pipe(
          Effect.provide(FocusPendingTarget.layer),
          Effect.provideService(OperatorController, loaded.controller),
        ) as Effect.Effect<unknown>,
      );
    return {
      ...loaded,
      element,
      mount,
      focusOn,
      focused,
      pick,
      closeDialog,
      unmount,
      flushFrames,
      land,
      back: () => history.go(-1),
      push: (url: string) => history.push(url, undefined),
      entries: () => memory.entries(),
    };
  }

  it("lands after focus moves, key repeats and presses that leave focus nowhere or where it was", async () => {
    const { store, element, mount, focusOn, focused, pick, land, entries } = await navigationHarness();
    const link = element("navLink-connections");
    focusOn(link);
    press();
    await pick("/connectors/github#tools")();
    await store.routeChanged("/connectors/github");
    moveFocus();
    press();
    press();
    mount("connectorHeading-github");
    await land();
    focusOn(null);
    press();
    await pick("/connectors/linear#tools")();
    await store.routeChanged("/connectors/linear");
    press();
    mount("connectorHeading-linear");
    await land();
    expect(focused).toEqual(["connectorHeading-github", "connectorHeading-linear"]);
    expect(entries()).toEqual(["/endpoints", "/connectors/github#tools", "/connectors/linear#tools"]);
  });

  it("yields once a later press leaves focus on another control that is still there", async () => {
    const { store, element, mount, focusOn, focused, pick, land, entries } = await navigationHarness();
    const steps = [
      { href: "/connectors/github#tools", path: "/connectors/github", heading: "connectorHeading-github", at: 0 },
      { href: "/connectors/linear#tools", path: "/connectors/linear", heading: "connectorHeading-linear", at: 1 },
      { href: "/activity", path: "/activity", heading: "activityHeading", at: 2 },
    ];
    for (const { href, path, heading, at } of steps) {
      focusOn(element("paletteInput"));
      press();
      const write = pick(href);
      const reopen = () => {
        press();
        focusOn(element("paletteInput"));
      };
      if (at === 0) reopen();
      await write();
      if (at === 1) reopen();
      await store.routeChanged(path);
      expect(store.getState()).toMatchObject({ pendingFocus: heading });
      if (at === 2) reopen();
      mount(heading);
      await land();
      expect(store.getState()).toMatchObject({ pendingFocus: null, focusIfLost: null });
    }
    const inert = element("behindDialog");
    inert.inert = true;
    focusOn(element("navLink-endpoints"));
    press();
    await pick("/endpoints")();
    await store.routeChanged("/endpoints");
    press();
    focusOn(inert);
    mount("endpointsHeading");
    await land();
    expect(focused).toEqual(["endpointsHeading"]);
    expect(entries()).toEqual([
      "/endpoints",
      "/connectors/github#tools",
      "/connectors/linear#tools",
      "/activity",
      "/endpoints",
    ]);
  });

  it("counts from the history change for Back, and a later request is not a navigation's", async () => {
    const { store, controller, element, mount, focusOn, focused, pick, land, back } = await navigationHarness();
    press();
    await pick("/activity")();
    press();
    back();
    await store.routeChanged("/endpoints");
    mount("endpointsHeading");
    await land();
    expect(focused).toEqual(["endpointsHeading"]);

    await Effect.runPromise(controller.requestFocusIfLost("refreshActivity"));
    press();
    focusOn(element("searchTrigger"));
    focusOn(null);
    mount("refreshActivity");
    await land();
    expect(focused).toEqual(["endpointsHeading", "refreshActivity"]);
  });

  it("a tab-change pick or a closing dialog asks for its fallback once its own popup has left, only while focus is lost, unless a newer focus request or, for a tab, a navigation owns focus", async () => {
    const { store, mount, unmount, focusOn, pick, closeDialog, flushFrames, land, back } = await navigationHarness();
    press();
    await pick("/connectors/github#tools")();
    await store.routeChanged("/connectors/github");
    mount("connectorHeading-github");
    await land();
    mount("connectorTab-connection");
    mount("connectorTab-tools");

    focusOn(null);
    const lost = pick("/connectors/github#connection", "connectorTab-connection")();
    await flushFrames();
    await lost;
    expect(store.getState()).toMatchObject({ focusIfLost: "connectorTab-connection" });
    await land();

    mount("searchDialog");
    focusOn(null);
    const beforeBack = store.getState().focusRequestId;
    const backed = pick("/connectors/github#tools", "connectorTab-tools")();
    back();
    unmount("searchDialog");
    await flushFrames();
    await backed;
    expect(store.getState().focusRequestId).toBe(beforeBack);
    await pick("/connectors/github#connection")();

    focusOn(null);
    const overtaken = pick("/connectors/github#tools", "connectorTab-tools")();
    back();
    back();
    await store.routeChanged("/endpoints");
    await flushFrames();
    await overtaken;
    expect(store.getState()).toMatchObject({ pendingFocus: "endpointsHeading", focusIfLost: null });
    await land();

    mount("searchTrigger");
    mount("searchDialog");
    focusOn(null);
    const closed = closeDialog("searchTrigger");
    await flushFrames();
    await flushFrames();
    expect(store.getState().focusIfLost).toBeNull();
    unmount("searchDialog");
    mount("searchDialog");
    await flushFrames();
    await closed;
    unmount("searchDialog");
    expect(store.getState()).toMatchObject({ focusIfLost: "searchTrigger" });
    await land();

    focusOn(mount("schemeTab-light"));
    const before = store.getState().focusRequestId;
    const held = closeDialog("searchTrigger");
    await flushFrames();
    await held;
    expect(store.getState().focusRequestId).toBe(before);

    press();
    await pick("/connectors/github")();
    await store.routeChanged("/connectors/github");
    await land();
    focusOn(null);
    const closedDuringBack = closeDialog("searchTrigger");
    back();
    await store.routeChanged("/endpoints");
    await flushFrames();
    await closedDuringBack;
    expect(store.getState()).toMatchObject({ pendingFocus: "endpointsHeading", focusIfLost: null });
  });
});

describe("operator unreadable collections", () => {
  it.each(["truncated JSON", "{}"])("reports an unreadable token collection instead of no tokens: %s", async (body) => {
    const loaded = await loadStore({
      id: "session",
      getToken: async () => "token",
    });
    const { store, fetchMock } = loaded;
    await bootMaintainer(loaded);
    fetchMock.mockResolvedValueOnce(new Response(body, { status: 200 }));
    await store.loadAccessTokens();
    expect(store.getState().tokenPhase).toBe("error");
    expect(store.getState().tokenNotice).toBeNull();
    fetchMock.mockResolvedValueOnce(Response.json({ agents: [{ name: "recovered", state: "none" }] }));
    await store.loadAccessTokens();
    expect(store.getState().tokenPhase).toBe("ready");
    expect(store.getState().tokens[0]?.name).toBe("recovered");
  });
});

describe("operator recovery bounds and snapshot ordering", () => {
  it("INV-4: fences queued focus and suppresses passive recovery until a new Clerk session", async () => {
    const { store, clerk, fetchMock, windowListeners, changeSession } = await loadStore({
      id: "a",
      getToken: async () => "a",
    });
    fetchMock.mockImplementation(async () => Response.json(uiData("operator")));
    await store.boot();
    await vi.waitFor(() => expect(store.getState().contractPhase).toBe("ready"));
    vi.useFakeTimers();
    clerk.signOut.mockImplementation(() => new Promise(() => {}));
    windowListeners.get("focus")?.();
    store.signOut();
    fetchMock.mockClear();
    await vi.advanceTimersByTimeAsync(200);
    expect(store.getState().session).toBe("gated");
    await vi.advanceTimersByTimeAsync(2100);
    windowListeners.get("focus")?.();
    await store.retryLoad();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(store.getState().data).toBeNull();
    changeSession({ id: "b", getToken: async () => "b" });
    await vi.advanceTimersByTimeAsync(0);
    expect(store.getState().session).toBe("ready");
  });

  it("INV-4 INV-10: bounds stalled session-token acquisition and fences its late continuation", async () => {
    const token = vi.fn(async () => "token");
    const { store, fetchMock, windowListeners } = await loadStore({
      id: "a",
      getToken: token,
    });
    vi.useFakeTimers();
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 503 }));
    await store.boot();
    const pending = deferred<string>();
    token.mockReturnValueOnce(pending.promise);
    await vi.advanceTimersByTimeAsync(2000);
    expect(store.getState().recoveryPending).toBe(true);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(store.getState().recoveryPending).toBe(false);
    expect(store.getState().loadFailure).toBe("network");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    fetchMock.mockImplementation(async () => Response.json(uiData("recovered")));
    await store.retryLoad();
    pending.resolve("stale-token");
    windowListeners.get("focus")?.();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(store.getState().data?.serverInfo.name).toBe("recovered");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("INV-4: bounds gated Access retries and resumes admission checks on focus", async () => {
    const { store, fetchMock, windowListeners } = await loadStore(
      { id: "unused", getToken: async () => "unused" },
      { kind: "cloudflare-access" },
    );
    vi.useFakeTimers();
    fetchMock.mockImplementation(async () => Response.json({ problem: "identity_unavailable" }, { status: 503 }));
    await store.boot();
    expect(store.getState().session).toBe("gated");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchMock).toHaveBeenCalledTimes(5);
    expect(store.getState().data).toBeNull();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchMock).toHaveBeenCalledTimes(5);
    fetchMock.mockImplementation(async () => Response.json(uiData("recovered")));
    windowListeners.get("focus")?.();
    await vi.advanceTimersByTimeAsync(200);
    expect(store.getState().session).toBe("ready");
    expect(store.getState().data?.serverInfo.name).toBe("recovered");
  });

  it("INV-10: polls status for a bounded OAuth window without replaying authorization", async () => {
    const { store, fetchMock, declare } = await loadStore({
      id: "a",
      getToken: async () => "a",
    });
    declare(["svc"]);
    const connector = {
      id: "svc",
      status: "auth_required",
      oauth: true,
      tools: [],
      toolCount: 0,
    };
    fetchMock.mockImplementation(async (path: string) =>
      Response.json(path === "/ui/data" ? { ...uiData("operator"), connectors: [connector] } : connector),
    );
    await store.boot();
    await vi.waitFor(() => expect(store.getState().data?.connectors[0]?.status).toBe("auth_required"));
    vi.useFakeTimers();
    fetchMock.mockImplementation(async (path: string) =>
      Response.json(
        path.startsWith("/ui/oauth/")
          ? {
              state: "auth_required",
              authorizationUrl: "https://provider.test/consent",
            }
          : connector,
      ),
    );
    await store.startOAuth("svc", "continue");
    await vi.advanceTimersByTimeAsync(60_000);
    const count = fetchMock.mock.calls.length;
    expect(fetchMock.mock.calls.filter(([path]) => String(path).startsWith("/ui/connectors/")).length).toBeGreaterThan(
      2,
    );
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchMock).toHaveBeenCalledTimes(count);
    expect(fetchMock.mock.calls.filter(([path]) => String(path).startsWith("/ui/oauth/"))).toHaveLength(1);
  });
});

describe("operator role changes", () => {
  const PRIVILEGED = ["/ui/data", "/ui/connectors/", "/ui/api/activity", "/ui/access-tokens"];
  const privileged = (paths: string[]) => paths.filter((path) => PRIVILEGED.some((prefix) => path.startsWith(prefix)));

  async function maintainerWithState() {
    const loaded = await loadStore({ id: "session", getToken: async () => "token" });
    loaded.declare(["github"]);
    const waiting = { id: "github", status: "auth_required", oauth: true, tools: [], toolCount: 0 };
    loaded.fetchMock.mockImplementation(async (path: string) => {
      if (path === "/ui/data") return Response.json({ ...uiData("maintainer data"), connectors: [waiting] });
      if (path.startsWith("/ui/connectors/")) return Response.json(waiting);
      if (path.startsWith("/ui/api/activity")) return Response.json({ events: [{ connectorId: "maintainer event" }] });
      if (path === "/ui/access-tokens")
        return Response.json({ agents: [{ name: "maintainer token", state: "issued", issuedAt: NOW }] });
      return Response.json({}, { status: 404 });
    });
    await loaded.store.boot();
    await vi.waitFor(() => expect(loaded.store.getState().data?.connectors[0]?.status).toBe("auth_required"));
    await loaded.store.loadActivity(true);
    await loaded.store.loadAccessTokens();
    expect(loaded.store.getState()).toMatchObject({ role: "maintainer", activityPhase: "ready", tokenPhase: "ready" });
    return loaded;
  }

  async function tryPrivilegedReads(loaded: Awaited<ReturnType<typeof loadStore>>) {
    vi.useFakeTimers();
    loaded.windowListeners.get("focus")?.();
    await vi.advanceTimersByTimeAsync(60_000);
    await loaded.store.refreshConnector("github");
    await loaded.store.loadActivity(true);
    await loaded.store.loadAccessTokens();
    await loaded.store.rotateAgentToken("maintainer token");
  }

  it.each([
    ["503", () => Response.json({ error: "unavailable" }, { status: 503 })],
    ["network error", () => Promise.reject(new TypeError("Failed to fetch"))],
  ] as const)(
    "INV-4: maintainer, then a %s on refresh, then member drops every maintainer fact and request",
    async (_name, failure) => {
      const loaded = await maintainerWithState();
      const { store, configMock, paths } = loaded;
      configMock.mockImplementationOnce(failure as () => Promise<Response>);
      await store.loadOperatorContract();
      expect(store.getState()).toMatchObject({ contract: null, contractPhase: "error", role: "maintainer" });

      configMock.mockImplementation(async () => contract("member"));
      const generation = store.getState().generation;
      await store.retryLoad();
      await vi.waitFor(() => expect(store.getState()).toMatchObject({ session: "ready", role: "member" }));
      const member = store.getState();
      expect(member.generation).toBeGreaterThan(generation);
      expect(member).toMatchObject({
        session: "ready",
        role: "member",
        data: null,
        tokens: [],
        activityEvents: [],
        activityPhase: "idle",
        tokenPhase: "idle",
        connectorFailures: {},
      });
      expect(member.contract?.role).toBe("member");
      expect(JSON.stringify(member)).not.toMatch(/maintainer (data|event|token)/);

      paths.length = 0;
      await tryPrivilegedReads(loaded);
      expect(privileged(paths)).toEqual([]);
    },
  );
});

describe("operator connection writes", () => {
  const writes = (paths: string[]) =>
    paths.filter((path) => path.startsWith("/ui/credentials/") || path.startsWith("/ui/oauth/"));

  it("INV-4: an identity change between a write's checks and its dispatch sends nothing", async () => {
    const loaded = await loadStore({ id: "sess_a", getToken: async () => "token-a" });
    const { store, fetchMock, configMock, paths } = loaded;
    configMock.mockImplementation(async () => contract("member"));
    await store.boot();
    expect(store.getState()).toMatchObject({ session: "ready", role: "member" });
    configMock.mockImplementation(() => new Promise<Response>(() => {}));
    fetchMock.mockImplementation(async () => Response.json({ state: "ok" }));
    let dispatched = false;
    loaded.beforeDispatch((path) => {
      if (!path.startsWith("/ui/credentials/")) return;
      dispatched = true;
      loaded.changeSession({ id: "sess_b", getToken: async () => "token-b" });
    });
    await store.saveCredential("notes", { values: { token: "typed" } });
    expect(dispatched).toBe(true);
    expect(writes(paths)).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(store.getState()).toMatchObject({ session: "gated", credentialNotice: null });
  });

  it("INV-4: a member writes only to their own personal connectors, with the actions manage names", async () => {
    const { store, fetchMock, configMock, paths } = await loadStore({ id: "session", getToken: async () => "token" });
    configMock.mockImplementation(async () => contract("member"));
    await store.boot();
    expect(store.getState()).toMatchObject({ session: "ready", role: "member" });
    fetchMock.mockImplementation(async () => Response.json({ state: "ok" }));
    await store.startOAuth("slack", "continue");
    await store.saveCredential("notes", { values: { token: "typed" } });
    await store.startOAuth("calendar", "continue");
    await store.saveCredential("github", { value: "typed" });
    await store.disconnectOAuth("drive");
    expect(writes(paths)).toEqual(["/ui/oauth/slack?mode=continue", "/ui/credentials/notes"]);
    expect(store.getState().oauthNotice?.tone).toBe("error");
    expect(store.getState().credentialNotice?.tone).toBe("error");
  });
});

describe("actions revalidate at dispatch", () => {
  const none = (name: string) => ({ name, state: "none" as const, revision: `${name}-none` });
  const issued = (name: string) => ({ name, state: "issued" as const, issuedAt: NOW, revision: `${name}-issued` });
  function heldSession() {
    let armed = false;
    let taken: ReturnType<typeof deferred<string>> | null = null;
    return {
      session: {
        id: "session",
        getToken: () => {
          if (!armed) return Promise.resolve("token");
          armed = false;
          taken = deferred<string>();
          return taken.promise;
        },
      } as FakeSession,
      hold() {
        armed = true;
      },
      release() {
        taken!.resolve("token");
      },
    };
  }
  const sent = (fetchMock: ReturnType<typeof vi.fn>, method: string) =>
    fetchMock.mock.calls
      .filter(([, init]) => (init as RequestInit | undefined)?.method === method)
      .map(([path]) => path);

  it.each([503, 499])("leaves a slot unresolved after %i until a list read that started afterwards", async (status) => {
    {
      const loaded = await loadStore({ id: "session", getToken: async () => "token" });
      const { store, fetchMock, window } = loaded;
      await bootMaintainer(loaded);
      fetchMock.mockResolvedValueOnce(Response.json({ agents: [none("triage")] }));
      await store.loadAccessTokens();
      const early = deferred<Response>();
      fetchMock.mockReturnValueOnce(early.promise);
      const earlyRead = store.loadAccessTokens();
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
      fetchMock.mockResolvedValueOnce(Response.json({ error: "unknown" }, { status }));
      await store.rotateAgentToken("triage");
      early.resolve(Response.json({ agents: [none("triage")] }));
      await earlyRead;
      window.confirm = vi.fn(() => true);
      await store.rotateAgentToken("triage");
      expect(sent(fetchMock, "POST")).toEqual(["/ui/access-tokens/triage"]);
      expect(window.confirm).not.toHaveBeenCalled();
      expect(store.getState().unresolvedSlots).toEqual(["triage"]);
      fetchMock.mockResolvedValueOnce(Response.json({ agents: [none("triage")] }));
      await store.loadAccessTokens();
      expect(store.getState().unresolvedSlots).toEqual([]);
      fetchMock.mockResolvedValueOnce(Response.json({ token: "cta_x", agent: issued("triage") }));
      await store.rotateAgentToken("triage");
      expect(sent(fetchMock, "POST")).toEqual(["/ui/access-tokens/triage", "/ui/access-tokens/triage"]);
    }
  });

  function memberContract(actions: Array<"save" | "test" | "clear">): Response {
    const body = structuredClone(OPERATOR_V2_MEMBER) as typeof OPERATOR_V2_MEMBER & Record<string, unknown>;
    const notes = body.connectors.find((c) => c.id === "notes")!;
    (notes.manage as { actions: string[] }).actions = actions;
    return Response.json(body);
  }

  async function bootMember(session: FakeSession, actions: Array<"save" | "test" | "clear">) {
    const loaded = await loadStore(session);
    loaded.configMock.mockResolvedValueOnce(memberContract(actions));
    await loaded.store.boot();
    expect(loaded.store.getState()).toMatchObject({ session: "ready", role: "member" });
    return loaded;
  }

  it("refuses a member's confirmed Clear when a refresh during the token await drops clear", async () => {
    const held = heldSession();
    const { store, fetchMock, configMock } = await bootMember(held.session, ["save", "test", "clear"]);
    held.hold();
    const clearing = store.removeCredential("notes");
    configMock.mockResolvedValueOnce(memberContract(["save"]));
    const refresh = store.loadOperatorContract();
    await vi.waitFor(() => expect(configMock).toHaveBeenCalledTimes(2));
    await refresh;
    held.release();
    await clearing;
    expect(sent(fetchMock, "DELETE")).toEqual([]);
  });
});

describe("token mutations compare and swap on the slot revision (#837)", () => {
  const simon = {
    name: "simon-ada",
    state: "issued" as const,
    issuedAt: "2026-10-01T09:30:00.000Z",
    revision: "simonAdaIssuedRevision",
  };
  const calls = (fetchMock: ReturnType<typeof vi.fn>) =>
    fetchMock.mock.calls
      .filter(([, init]) => ["POST", "DELETE"].includes((init as RequestInit | undefined)?.method ?? "GET"))
      .map(([path, init]) => [
        (init as RequestInit).method,
        path,
        (init as RequestInit).body === undefined ? undefined : JSON.parse(String((init as RequestInit).body)),
      ]);

  it("sends expect with the revision the operator confirmed against", async () => {
    const loaded = await loadStore({ id: "session", getToken: async () => "token" });
    const { store, fetchMock, window } = loaded;
    await bootMaintainer(loaded);
    fetchMock.mockResolvedValueOnce(
      Response.json({
        agents: [
          { ...simon, revision: "r1" },
          { name: "triage", state: "none", revision: "t1" },
        ],
      }),
    );
    await store.loadAccessTokens();
    window.confirm = vi.fn(() => true);
    fetchMock.mockResolvedValueOnce(Response.json({ token: "cta_a", agent: { ...simon, revision: "r2" } }));
    await store.rotateAgentToken("simon-ada");
    await store.confirmTokenAction();
    fetchMock.mockResolvedValueOnce(
      Response.json({ agent: { name: "simon-ada", state: "revoked", revokedAt: NOW, revision: "r3" } }),
    );
    await store.revokeAgentToken("simon-ada");
    await store.confirmTokenAction();
    fetchMock.mockResolvedValueOnce(
      Response.json({ token: "cta_b", agent: { name: "triage", state: "issued", issuedAt: NOW, revision: "t2" } }),
    );
    await store.rotateAgentToken("triage");
    expect(calls(fetchMock)).toEqual([
      ["POST", "/ui/access-tokens/simon-ada", { expect: "r1" }],
      ["DELETE", "/ui/access-tokens/simon-ada", { expect: "r2" }],
      ["POST", "/ui/access-tokens/triage", { expect: "t1" }],
    ]);
    expect(store.getState().tokens.find((slot) => slot.name === "simon-ada")?.revision).toBe("r3");
  });

  it("says a 409 slot_changed in fixed words, leaves the slot unresolved and sends nothing more", async () => {
    const loaded = await loadStore({ id: "session", getToken: async () => "token" });
    const { store, fetchMock, window } = loaded;
    await bootMaintainer(loaded);
    fetchMock.mockResolvedValueOnce(Response.json({ agents: [{ ...simon, revision: "r1" }] }));
    await store.loadAccessTokens();
    window.confirm = vi.fn(() => true);
    fetchMock.mockResolvedValueOnce(
      Response.json({ error: "slot moved: route text", code: "slot_changed" }, { status: 409 }),
    );
    await store.rotateAgentToken("simon-ada");
    expect(store.getState().tokenConfirm).toEqual({ name: "simon-ada", action: "rotate" });
    await store.confirmTokenAction();
    expect(store.getState().tokenNotice).toEqual({ message: "Changed since you looked. Refresh.", tone: "error" });
    expect(store.getState().unresolvedSlots).toEqual(["simon-ada"]);
    await store.rotateAgentToken("simon-ada");
    await store.revokeAgentToken("simon-ada");
    expect(store.getState().tokenConfirm).toBeNull();
    await store.confirmTokenAction();
    expect(calls(fetchMock)).toHaveLength(1);
  });

  it("never dispatches against a slot read without a revision, and shows it unresolved", async () => {
    const loaded = await loadStore({ id: "session", getToken: async () => "token" });
    const { store, fetchMock } = loaded;
    await bootMaintainer(loaded);
    const bare = { name: "simon-ada", state: "issued" as const, issuedAt: "2026-10-01T09:30:00.000Z" };
    fetchMock.mockResolvedValueOnce(Response.json({ agents: [bare, { name: "triage", state: "none" }] }));
    await store.loadAccessTokens();
    await store.rotateAgentToken("triage");
    await store.rotateAgentToken("simon-ada");
    await store.revokeAgentToken("simon-ada");
    await store.confirmTokenAction();
    expect(store.getState().tokenConfirm).toBeNull();
    expect(calls(fetchMock)).toEqual([]);
  });
});

describe("one generation fence per agent slot", () => {
  const triageNone = (revision = "triageNoneRevision0000") => ({ name: "triage", state: "none", revision });
  const triageIssued = (issuedAt = NOW, revision = "triageIssuedRevision00") => ({
    name: "triage",
    state: "issued",
    issuedAt,
    revision,
  });
  const writes = (mock: ReturnType<typeof vi.fn>) =>
    mock.mock.calls.filter(([, init]) => ["POST", "DELETE"].includes((init as RequestInit | undefined)?.method ?? ""));

  it("a late mutation success must not replace a newer list revision", async () => {
    const loaded = await loadStore({ id: "session", getToken: async () => "token" });
    const { store, fetchMock, window } = loaded;
    await bootMaintainer(loaded);
    fetchMock.mockResolvedValueOnce(Response.json({ agents: [triageNone("r0")] }));
    await store.loadAccessTokens();
    const response = deferred<Response>();
    fetchMock.mockReturnValueOnce(response.promise);
    const pending = store.rotateAgentToken("triage");
    await vi.waitFor(() => expect(writes(fetchMock)).toHaveLength(1));
    const newer = triageIssued("2026-10-15T12:01:00.000Z", "r2");
    fetchMock.mockResolvedValueOnce(Response.json({ agents: [newer] }));
    await store.loadAccessTokens();
    response.resolve(Response.json({ token: "cta_old", agent: triageIssued(NOW, "r1") }));
    await pending;
    const snapshot = store.getState();
    expect.soft(snapshot.unresolvedSlots.includes("triage") || snapshot.tokens[0]?.revision === "r2").toBe(true);
    window.confirm = vi.fn(() => true);
    fetchMock.mockResolvedValueOnce(
      Response.json({ agent: { name: "triage", state: "revoked", revokedAt: NOW, revision: "r3" } }),
    );
    await store.revokeAgentToken("triage");
    const last = writes(fetchMock).at(-1)!;
    expect(last[1]?.body).not.toBe(JSON.stringify({ expect: "r1" }));
  });

  it.each([
    { token: "", agent: triageIssued() },
    { token: "cta_a", agent: { name: "triage", state: "issued" } },
    { token: "cta_a", agent: triageNone() },
  ])("malformed 200 does not resolve a slot: %j", async (payload) => {
    const loaded = await loadStore({ id: "session", getToken: async () => "token" });
    const { store, fetchMock } = loaded;
    await bootMaintainer(loaded);
    fetchMock.mockResolvedValueOnce(Response.json({ agents: [triageNone()] }));
    await store.loadAccessTokens();
    fetchMock.mockResolvedValueOnce(Response.json(payload));
    await store.rotateAgentToken("triage");
    expect(store.getState().unresolvedSlots).toContain("triage");
  });
});

describe("stale identities and superseded secrets stay bound to the request that made them", () => {
  const none = { name: "triage", state: "none", revision: "r0" };
  const issued = { name: "triage", state: "issued", issuedAt: NOW, revision: "r1" };
  const writes = (mock: ReturnType<typeof vi.fn>) =>
    mock.mock.calls.filter(([, init]) => ["POST", "DELETE"].includes((init as RequestInit | undefined)?.method ?? ""));

  it("an abandoned identity's completion must not leave a fresh identity's row silently actionable", async () => {
    const loaded = await loadStore({ id: "a", getToken: async () => "a" });
    const { store, fetchMock, changeSession } = loaded;
    await bootMaintainer(loaded);
    fetchMock.mockResolvedValueOnce(Response.json({ agents: [none] }));
    await store.loadAccessTokens();
    const old = deferred<Response>();
    fetchMock.mockReturnValueOnce(old.promise);
    const pending = store.rotateAgentToken("triage");
    await vi.waitFor(() => expect(writes(fetchMock)).toHaveLength(1));
    fetchMock.mockResolvedValueOnce(Response.json(uiData("b")));
    changeSession({ id: "b", getToken: async () => "b" });
    await vi.waitFor(() => expect(store.getState().data?.serverInfo.name).toBe("b"));
    fetchMock.mockResolvedValueOnce(Response.json({ agents: [none] }));
    await store.loadAccessTokens();
    old.resolve(Response.json({ token: "cta_old_identity", agent: issued }));
    await pending;
    expect(store.getState().createdToken).toBeNull();
    const shownAsResolved = !store.getState().unresolvedSlots.includes("triage");
    fetchMock.mockClear();
    fetchMock.mockResolvedValueOnce(Response.json({ token: "cta_b", agent: issued }));
    await store.rotateAgentToken("triage");
    expect({ shownAsResolved, dispatched: writes(fetchMock).length }).not.toEqual({
      shownAsResolved: true,
      dispatched: 0,
    });
    expect(shownAsResolved).toBe(true);
    expect(writes(fetchMock)).toHaveLength(1);
  });

  it("a superseded secret remains bound to its requested agent, then dismissal and rereads cannot replay it", async () => {
    const loaded = await loadStore({ id: "a", getToken: async () => "a" }, undefined, "tokens");
    const { store, fetchMock } = loaded;
    await bootMaintainer(loaded);
    fetchMock.mockResolvedValueOnce(Response.json({ agents: [none] }));
    await store.loadAccessTokens();
    const delayed = deferred<Response>();
    fetchMock.mockReturnValueOnce(delayed.promise);
    const pending = store.rotateAgentToken("triage");
    await vi.waitFor(() => expect(writes(fetchMock)).toHaveLength(1));
    const revoked = { name: "triage", state: "revoked", revokedAt: NOW, revision: "r2" };
    fetchMock.mockResolvedValueOnce(Response.json({ agents: [revoked] }));
    await store.loadAccessTokens();
    delayed.resolve(Response.json({ token: "cta_once", agent: issued }));
    await pending;
    expect(store.getState()).toMatchObject({
      createdToken: "cta_once",
      createdTokenFor: "triage",
      tokens: [revoked],
      unresolvedSlots: ["triage"],
    });
    const handle = store.issuedTokenHandle()!;
    expect(handle).not.toContain("cta_once");
    expect(store.issuedTokenHandle()).toBe(handle);
    expect(store.issuedToken(handle)).toBe("cta_once");
    expect(store.issuedToken("issued-0" as typeof handle)).toBeNull();
    store.dismissCreatedToken();
    expect(store.issuedTokenHandle()).toBeNull();
    expect(store.issuedToken(handle)).toBeNull();
    fetchMock.mockResolvedValueOnce(Response.json({ agents: [revoked] }));
    await store.loadAccessTokens();
    store.routeChanged("/connections");
    store.routeChanged("/tokens");
    expect(store.getState()).toMatchObject({ createdToken: null, createdTokenFor: null });
    expect(writes(fetchMock)).toHaveLength(1);
  });
});

describe("token confirmations live in the row", () => {
  const simon = {
    name: "simon-ada",
    state: "issued" as const,
    issuedAt: "2026-10-01T09:30:00.000Z",
    revision: "simonAdaIssuedRevision",
  };
  const writes = (fetchMock: ReturnType<typeof vi.fn>) =>
    fetchMock.mock.calls.filter(([, init]) =>
      ["POST", "DELETE"].includes((init as RequestInit | undefined)?.method ?? ""),
    );

  it("asks before rotating or revoking, sends only on confirm, and refuses when the slot changed meanwhile", async () => {
    const loaded = await loadStore({ id: "session", getToken: async () => "token" });
    const { store, fetchMock } = loaded;
    await bootMaintainer(loaded);
    fetchMock.mockResolvedValueOnce(Response.json({ agents: [simon] }));
    await store.loadAccessTokens();
    await store.revokeAgentToken("simon-ada");
    expect(store.getState()).toMatchObject({
      tokenConfirm: { name: "simon-ada", action: "revoke" },
      pendingFocus: "confirm-cancel-token-simon-ada",
    });
    store.cancelTokenAction("token-revoke-simon-ada");
    expect(store.getState()).toMatchObject({ tokenConfirm: null, pendingFocus: "token-revoke-simon-ada" });
    await store.revokeAgentToken("simon-ada");
    await store.closeForRecovery();
    expect(store.getState().tokenConfirm).toBeNull();
    await store.confirmTokenAction();
    expect(writes(fetchMock)).toEqual([]);
    await store.rotateAgentToken("simon-ada");
    fetchMock.mockResolvedValueOnce(Response.json({ agents: [simon] }));
    await store.loadAccessTokens();
    await store.confirmTokenAction();
    expect(writes(fetchMock)).toEqual([]);
    expect(store.getState().tokenNotice?.message).toContain("changed, so nothing was sent");
    await store.rotateAgentToken("simon-ada");
    fetchMock.mockResolvedValueOnce(Response.json({ token: "cta_r", agent: { ...simon, issuedAt: NOW } }));
    await store.confirmTokenAction();
    expect(writes(fetchMock).map(([path, init]) => [path, (init as RequestInit).method])).toEqual([
      ["/ui/access-tokens/simon-ada", "POST"],
    ]);
    expect(store.getState().createdToken).toBeNull();
  });
});

describe("cached admission and scoped observations (#1113)", () => {
  const ids = ["crm", "tickets", "notes"];
  const row = (id: string, status = "ok") => ({
    id,
    status,
    oauth: true,
    tools: [],
    toolCount: 0,
    overlay: { id, status, tools: [], catalogAgeMs: 17, lastCall: null },
  });
  const untilAborted = (_path: string, init: RequestInit) =>
    new Promise<Response>((_, reject) => init.signal!.addEventListener("abort", () => reject(init.signal!.reason)));
  async function ready(connectorIds = ids) {
    const loaded = await loadStore({ id: "a", getToken: async () => "token" });
    loaded.declare(connectorIds);
    loaded.configMock.mockImplementation(async () => Response.json(v2(connectorIds.map((id) => ({ id })))));
    loaded.fetchMock.mockImplementation(async (path: string) =>
      Response.json(
        path === "/ui/data"
          ? { ...uiData("operator"), connectors: connectorIds.map((id) => row(id)) }
          : row(path.split("/").at(-1)!),
      ),
    );
    await loaded.store.boot();
    await vi.waitFor(() => expect(loaded.store.getState().contract?.live.connectors).toHaveLength(connectorIds.length));
    return loaded;
  }

  it("refreshes one connector and atomically publishes its detail overlay without a config read", async () => {
    const { store, fetchMock, paths } = await ready();
    paths.length = 0;
    const pending = deferred<Response>();
    fetchMock.mockImplementation(() => pending.promise);
    const pairs: string[] = [];
    const unsubscribe = store.subscribe(() => {
      const state = store.getState();
      if (state.data?.connectors[0]?.status !== "loading")
        pairs.push(
          `${state.data?.connectors[0]?.status}/${state.contract?.live.connectors.find((r) => r.id === "crm")?.status}`,
        );
    });
    const first = store.refreshConnector("crm");
    const second = store.refreshConnector("crm");
    await vi.waitFor(() => expect(paths).toEqual(["/ui/connectors/crm"]));
    pending.resolve(Response.json(row("crm", "auth_required")));
    await Promise.all([first, second]);
    unsubscribe();
    expect(pairs).toEqual(["auth_required/auth_required", "auth_required/auth_required"]);
    expect(store.getState()).toMatchObject({ admissionValid: true, contractPhase: "ready" });
  });

  it("focus probes only unhealthy rows, and retries failures with a bounded scoped budget", async () => {
    const { store, fetchMock, paths, windowListeners } = await ready();
    fetchMock.mockImplementation(async (path: string) => Response.json(row(path.split("/").at(-1)!, "auth_required")));
    await store.refreshConnector("crm");
    paths.length = 0;
    vi.useFakeTimers();
    windowListeners.get("focus")?.();
    await vi.advanceTimersByTimeAsync(200);
    expect(paths).toEqual(["/ui/connectors/crm"]);
    fetchMock.mockResolvedValue(new Response(null, { status: 503 }));
    await store.refreshConnector("crm");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(paths.filter((p) => p === "/ui/connectors/crm")).toHaveLength(6);
    const before = paths.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(paths).toHaveLength(before);
    expect(paths.every((p) => p === "/ui/connectors/crm")).toBe(true);
  });

  it("shows each stored row at once, then reads it live once, leaving a stored timeout parked", async () => {
    const loaded = await loadStore({ id: "a", getToken: async () => "token" });
    loaded.declare(ids);
    loaded.configMock.mockImplementation(async () => Response.json(v2(ids.map((id) => ({ id })))));
    const live = deferred<void>();
    const stored = (id: string) => {
      const base = row(id, id === "notes" ? "error" : "ok");
      const problem = id === "notes" ? { problem: "connector_timeout" } : {};
      return {
        ...base,
        ...problem,
        observedAgeMs: 4_000,
        overlay: { ...base.overlay, ...problem, observedAgeMs: 4_000 },
      };
    };
    loaded.fetchMock.mockImplementation(async (path: string, _init: RequestInit, requested?: string) => {
      if (path === "/ui/data") return Response.json({ ...uiData("operator"), connectors: ids.map((id) => row(id)) });
      const id = path.split("/").at(-1)!;
      if (requested?.endsWith("?observation=stored")) return Response.json(stored(id));
      await live.promise;
      return Response.json(row(id));
    });
    await loaded.store.boot();
    await vi.waitFor(() => expect(loaded.store.getState().contract?.live.connectors).toHaveLength(ids.length));
    expect(loaded.store.getState().contract?.live.connectors.find((c) => c.id === "crm")?.observedAgeMs).toBe(4_000);
    const observedAt = loaded.store.getState().contract?.live.connectors.find((c) => c.id === "crm")?.observedAt;
    expect(observedAt).toBeLessThanOrEqual(Date.now() - 4_000);
    expect(loaded.store.getState().data?.connectors.find((c) => c.id === "crm")?.observedAt).toBe(observedAt);
    expect(loaded.storedReads.sort()).toEqual(ids.map((id) => `/ui/connectors/${id}`).sort());
    live.resolve();
    await vi.waitFor(() =>
      expect(
        loaded.store.getState().contract?.live.connectors.find((c) => c.id === "crm")?.observedAgeMs,
      ).toBeUndefined(),
    );
    const liveReads = loaded.paths.filter((p) => p.startsWith("/ui/connectors/")).length - loaded.storedReads.length;
    expect(liveReads).toBe(2);
    expect(loaded.store.getState().data?.connectors.find((c) => c.id === "notes")).toMatchObject({
      problem: "connector_timeout",
      observedAgeMs: 4_000,
    });
    const storedBefore = loaded.storedReads.length;
    loaded.paths.length = 0;
    await loaded.store.loadOperatorContract();
    expect(loaded.storedReads).toHaveLength(storedBefore);
    expect(loaded.paths.filter((p) => p.startsWith("/ui/connectors/")).sort()).toEqual(
      ids.map((id) => `/ui/connectors/${id}`).sort(),
    );
    await vi.waitFor(() =>
      expect(loaded.store.getState().data?.connectors.find((c) => c.id === "notes")?.observedAgeMs).toBeUndefined(),
    );
  });

  it("runs stored reads and their live follow-ups through one queue of twelve", async () => {
    const many = Array.from({ length: 16 }, (_, index) => `svc${index}`);
    const loaded = await loadStore({ id: "a", getToken: async () => "token" });
    loaded.declare(many);
    loaded.configMock.mockImplementation(async () => Response.json(v2(many.map((id) => ({ id })))));
    const live = deferred<void>();
    let inFlight = 0;
    let max = 0;
    loaded.fetchMock.mockImplementation(async (path: string, _init: RequestInit, requested?: string) => {
      if (path === "/ui/data") return Response.json({ ...uiData("operator"), connectors: many.map((id) => row(id)) });
      const id = path.split("/").at(-1)!;
      max = Math.max(max, ++inFlight);
      try {
        if (requested?.endsWith("?observation=stored")) {
          const base = row(id);
          return Response.json({ ...base, observedAgeMs: 1_000, overlay: { ...base.overlay, observedAgeMs: 1_000 } });
        }
        await live.promise;
        return Response.json(row(id));
      } finally {
        inFlight--;
      }
    });
    await loaded.store.boot();
    await vi.waitFor(() => expect(inFlight).toBe(12));
    expect(max).toBe(12);
    live.resolve();
    await vi.waitFor(() =>
      expect(loaded.store.getState().contract?.live.connectors.every((c) => c.observedAt === undefined)).toBe(true),
    );
    expect(max).toBe(12);
    expect(loaded.storedReads).toHaveLength(16);
    expect(loaded.paths.filter((p) => p.startsWith("/ui/connectors/"))).toHaveLength(32);
  });

  it("keeps the page load's stored reads when the operator navigates before they land", async () => {
    const loaded = await loadStore({ id: "a", getToken: async () => "token" });
    loaded.declare(ids);
    loaded.configMock.mockImplementation(async () => Response.json(v2(ids.map((id) => ({ id })))));
    const held = deferred<void>();
    const signals: AbortSignal[] = [];
    loaded.fetchMock.mockImplementation(async (path: string, init: RequestInit, requested?: string) => {
      if (path === "/ui/data") return Response.json({ ...uiData("operator"), connectors: ids.map((id) => row(id)) });
      const id = path.split("/").at(-1)!;
      if (requested?.endsWith("?observation=stored")) {
        signals.push(init.signal as AbortSignal);
        await held.promise;
        const base = row(id);
        return Response.json({ ...base, observedAgeMs: 1_000, overlay: { ...base.overlay, observedAgeMs: 1_000 } });
      }
      return Response.json(row(id));
    });
    void loaded.store.boot();
    await vi.waitFor(() => expect(signals).toHaveLength(ids.length));
    loaded.store.routeChanged("/");
    expect(signals.some((signal) => signal.aborted)).toBe(false);
    held.resolve();
    await vi.waitFor(() =>
      expect(
        loaded.store
          .getState()
          .contract?.live.connectors.map((c) => c.id)
          .sort(),
      ).toEqual([...ids].sort()),
    );
  });

  it("serves every queued stored read before a live read that was waiting first", async () => {
    const many = Array.from({ length: 16 }, (_, index) => `svc${index}`);
    const loaded = await loadStore({ id: "a", getToken: async () => "token" });
    loaded.declare(many);
    loaded.configMock.mockImplementation(async () => Response.json(v2(many.map((id) => ({ id })))));
    const held: Array<() => void> = [];
    let holdLive = false;
    const started: string[] = [];
    loaded.fetchMock.mockImplementation(async (path: string, _init: RequestInit, requested?: string) => {
      if (path === "/ui/data") return Response.json({ ...uiData("operator"), connectors: many.map((id) => row(id)) });
      const id = path.split("/").at(-1)!;
      if (requested?.endsWith("?observation=stored")) {
        started.push(`stored:${id}`);
        const base = row(id);
        return Response.json({ ...base, observedAgeMs: 1_000, overlay: { ...base.overlay, observedAgeMs: 1_000 } });
      }
      started.push(`live:${id}`);
      if (holdLive) await new Promise<void>((resolve) => held.push(resolve));
      return Response.json(row(id));
    });
    await loaded.store.boot();
    await vi.waitFor(() => expect(started).toHaveLength(32));
    holdLive = true;
    started.length = 0;
    for (const id of many.slice(0, 14)) void loaded.store.refreshConnector(id);
    await vi.waitFor(() => expect(held).toHaveLength(12));
    loaded.paths.length = 0;
    void loaded.store.retryLoad();
    await vi.waitFor(() => expect(loaded.paths).toEqual([CONFIG, "/ui/data"]));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(started).toHaveLength(12);
    held.shift()!();
    await vi.waitFor(() => expect(started.filter((entry) => entry.startsWith("stored:"))).toHaveLength(16));
    expect(started.slice(12, 28)).toEqual(many.map((id) => `stored:${id}`));
    expect(started.slice(28).every((entry) => entry.startsWith("live:"))).toBe(true);
    holdLive = false;
    for (const release of held.splice(0)) release();
  });

  it("parks a timed-out connector until Refresh, and keeps polling one returning from consent", async () => {
    const { store, fetchMock, paths, windowListeners } = await ready();
    const timedOut = (id: string) => {
      const base = row(id, "error");
      return { ...base, problem: "connector_timeout", overlay: { ...base.overlay, problem: "connector_timeout" } };
    };
    const answer = (detail: (id: string) => object) => async (path: string) =>
      Response.json(
        path.startsWith("/ui/oauth/")
          ? { state: "auth_required", authorizationUrl: "https://issuer.example/consent" }
          : detail(path.split("/").at(-1)!),
      );
    fetchMock.mockImplementation(answer(timedOut));
    vi.useFakeTimers();
    await store.refreshConnector("crm");
    expect(store.getState().data?.connectors.find((c) => c.id === "crm")).toMatchObject({
      status: "error",
      problem: "connector_timeout",
    });
    paths.length = 0;
    await vi.advanceTimersByTimeAsync(60_000);
    windowListeners.get("focus")?.();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(paths).toEqual([]);
    await store.refreshConnector("crm");
    expect(paths).toEqual(["/ui/connectors/crm"]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(paths).toEqual(["/ui/connectors/crm"]);
    paths.length = 0;
    await store.startOAuth("crm", "continue");
    await vi.advanceTimersByTimeAsync(4000);
    expect(paths.filter((p) => p === "/ui/connectors/crm")).toHaveLength(3);
    fetchMock.mockImplementation(answer((id) => row(id)));
    await vi.advanceTimersByTimeAsync(2000);
    expect(store.getState().data?.connectors.find((c) => c.id === "crm")?.status).toBe("ok");
    const settled = paths.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(paths).toHaveLength(settled);
  });

  it("keeps a stale maintainer snapshot after admission's deadline and blocks reads, connection writes and tokens", async () => {
    const { store, configMock, paths } = await ready();
    const previous = store.getState().contract;
    const pending = deferred<Response>();
    configMock.mockImplementationOnce(() => pending.promise);
    vi.useFakeTimers();
    const refresh = store.loadOperatorContract();
    await vi.advanceTimersByTimeAsync(15_000);
    await refresh;
    expect(store.getState()).toMatchObject({ contract: previous, admissionValid: false, contractPhase: "error" });
    paths.length = 0;
    await store.loadActivity(true);
    await store.loadAccessTokens();
    await store.refreshConnector("crm");
    await store.saveCredential("crm", { value: "secret" });
    await store.rotateAgentToken("triage");
    expect(paths).toEqual([]);
    pending.resolve(Response.json(v2(ids.map((id) => ({ id })))));
    await vi.advanceTimersByTimeAsync(0);
    expect(store.getState()).toMatchObject({ admissionValid: true, contractPhase: "ready" });
    expect(paths.filter((p) => p.startsWith("/ui/connectors/"))).toHaveLength(3);
  });

  it("discards queued recovery reads after admission expires without clearing the snapshot or showing sign-in", async () => {
    const connectorIds = [
      "crm",
      "tickets",
      "notes",
      "calendar",
      "files",
      "tasks",
      "wiki",
      "chat",
      "forms",
      "mail",
      "maps",
      "drive",
      "billing",
      "docs",
    ];
    const { store, fetchMock, configMock, paths } = await ready(connectorIds);
    vi.useFakeTimers();
    fetchMock.mockImplementation(async () => new Response(null, { status: 503 }));
    await Promise.all(connectorIds.map((id) => store.refreshConnector(id)));
    const snapshot = store.getState().contract;
    const details: Array<ReturnType<typeof deferred<Response>>> = [];
    fetchMock.mockImplementation(() => {
      const detail = deferred<Response>();
      details.push(detail);
      return detail.promise;
    });
    const config = deferred<Response>();
    configMock.mockImplementationOnce(() => config.promise);
    paths.length = 0;
    const full = store.loadOperatorContract();
    await vi.advanceTimersByTimeAsync(2000);
    expect(details).toHaveLength(12);
    expect(paths).toEqual([CONFIG, ...connectorIds.slice(0, 12).map((id) => `/ui/connectors/${id}`)]);
    await vi.advanceTimersByTimeAsync(13_000);
    await full;
    expect(store.getState()).toMatchObject({ contract: snapshot, admissionValid: false, contractPhase: "error" });
    const requests = [...paths];
    details[0]!.resolve(Response.json(row("crm", "error")));
    await vi.advanceTimersByTimeAsync(0);
    expect(store.getState()).toMatchObject({
      session: "ready",
      gate: null,
      role: "maintainer",
      admissionValid: false,
      contractPhase: "error",
      data: { serverInfo: { name: "operator" } },
    });
    expect(store.getState().contract?.live.connectors).toHaveLength(14);
    expect(store.getState().data?.connectors).toHaveLength(14);
    expect(paths).toEqual(requests);
    expect(details).toHaveLength(12);
  });

  it.each([401, 403])("clears the snapshot on a real connector HTTP %s session refusal", async (status) => {
    const { store, fetchMock } = await ready();
    fetchMock.mockResolvedValueOnce(new Response(null, { status }));
    await store.refreshConnector("crm");
    expect(store.getState()).toMatchObject({ session: "gated", contract: null, data: null });
    expect(store.getState().gate?.message).toBe(
      status === 403
        ? "This Clerk account can't open Connecta's operator pages."
        : "Clerk session not accepted. Sign out and sign in again.",
    );
  });

  it.each([
    { source: "Refresh", status: 200 },
    { source: "Refresh", status: 503 },
    { source: "retry", status: 200 },
    { source: "retry", status: 503 },
  ])(
    "fences a $source read started during a credential save settling with HTTP $status",
    async ({ source, status }) => {
      const { store, fetchMock, paths } = await ready();
      vi.useFakeTimers();
      if (source === "retry") {
        fetchMock.mockResolvedValueOnce(new Response(null, { status: 503 }));
        await store.refreshConnector("crm");
      }
      const write = deferred<Response>();
      const readAnsweringDespiteAbort = deferred<Response>();
      const afterWrite = deferred<Response>();
      const detailSignals: AbortSignal[] = [];
      fetchMock.mockImplementation((path: string, init: RequestInit) => {
        if (path === "/ui/credentials/crm") return write.promise;
        expect(path).toBe("/ui/connectors/crm");
        detailSignals.push(init.signal as AbortSignal);
        return detailSignals.length === 1 ? readAnsweringDespiteAbort.promise : afterWrite.promise;
      });
      paths.length = 0;
      const save = store.saveCredential("crm", { value: "secret" });
      await vi.advanceTimersByTimeAsync(0);
      expect(paths).toEqual(["/ui/credentials/crm"]);
      const refresh = source === "Refresh" ? store.refreshConnector("crm") : undefined;
      await vi.advanceTimersByTimeAsync(source === "retry" ? 2000 : 0);
      expect(detailSignals).toHaveLength(1);
      expect(detailSignals[0]!.aborted).toBe(false);
      write.resolve(Response.json({ ok: status === 200 }, { status }));
      await save;
      await vi.advanceTimersByTimeAsync(0);
      expect(detailSignals[0]!.aborted).toBe(true);
      expect(paths).toEqual(["/ui/credentials/crm", "/ui/connectors/crm", "/ui/connectors/crm"]);
      afterWrite.resolve(Response.json(row("crm")));
      await vi.advanceTimersByTimeAsync(0);
      expect(store.getState().data?.connectors.find((c) => c.id === "crm")?.status).toBe("ok");
      readAnsweringDespiteAbort.resolve(Response.json(row("crm", "auth_required")));
      await refresh;
      await vi.advanceTimersByTimeAsync(0);
      expect(store.getState().data?.connectors.find((c) => c.id === "crm")?.status).toBe("ok");
      expect(store.getState().contract?.live.connectors.find((c) => c.id === "crm")?.status).toBe("ok");
      expect(store.getState().credentialNotice?.tone).toBe(status === 200 ? "info" : "error");
    },
  );

  it.each([
    [{ failure: "source", message: "Refused.", retryable: false }, null],
    [{ failure: "source", message: "Locked.", retryable: true }, "crm"],
    [{ failure: "rejected" }, "crm"],
    [{ failure: "timeout" }, "crm"],
  ])("a failed test-then-save %j offers saving unverified to %s", async (answer, untested) => {
    const { store, fetchMock } = await ready();
    fetchMock.mockImplementation(async (path: string) =>
      path === "/ui/credentials/crm" ? Response.json({ saved: false, ...answer }) : Response.json(row("crm")),
    );
    await store.saveCredential("crm", { value: "secret" }, "test");
    expect(store.getState().credentialUntested).toBe(untested);
  });

  it("puts a mixed candidate's bindings beside its values in the save, unchanged", async () => {
    const { store, fetchMock } = await ready();
    const bodies: unknown[] = [];
    fetchMock.mockImplementation(async (path: string, init: RequestInit) => {
      if (path === "/ui/credentials/crm") {
        bodies.push(JSON.parse(String(init.body)));
        return Response.json({ saved: true });
      }
      return Response.json(row("crm"));
    });
    const candidate = {
      values: { token: "secret-token" },
      bindings: { workspace: { source: "team", reference: "store://crm/workspace" } },
    };
    await store.saveCredential("crm", candidate, "test");
    await store.saveCredential("crm", { binding: { source: "team", reference: "store://crm/api" } });
    expect(bodies).toEqual([
      { ...candidate, verify: "test" },
      { binding: { source: "team", reference: "store://crm/api" } },
    ]);
    expect(store.getState()).toMatchObject({ credentialEditing: null, credentialUntested: null });
  });

  it.each([
    ["secret_reference_invalid", "isn't in its source's format"],
    ["secret_reference_not_allowed", "outside what its source may read"],
    ["secret_source_unknown", "no longer configured"],
    ["secret_references_unsupported", "doesn't keep references"],
  ])("words a refused reference (%s) itself, never in the route's words", async (problem, copy) => {
    const { store, fetchMock } = await ready();
    fetchMock.mockImplementation(async (path: string) =>
      path === "/ui/credentials/crm"
        ? Response.json({ error: "workspace: route words store://crm/private", problem }, { status: 400 })
        : Response.json(row("crm")),
    );
    await store.saveCredential("crm", { binding: { source: "team", reference: "store://crm/private" } }, "test");
    const notice = store.getState().credentialNotice;
    expect(notice).toMatchObject({ tone: "error", message: expect.stringContaining(copy) });
    expect(notice?.message).not.toContain("store://");
    expect(store.getState().credentialUntested).toBeNull();
  });

  it("a refused binding after a retryable source failure withdraws saving unverified, and so does an edit", async () => {
    const { store, fetchMock } = await ready();
    const answers = [
      Response.json({ saved: false, failure: "source", message: "Locked.", retryable: true }),
      Response.json({ error: "workspace: refused", problem: "secret_reference_not_allowed" }, { status: 400 }),
      Response.json({ saved: false, failure: "source", message: "Locked.", retryable: true }),
    ];
    fetchMock.mockImplementation(async (path: string) =>
      path === "/ui/credentials/crm" ? answers.shift()! : Response.json(row("crm")),
    );
    const binding = { binding: { source: "team", reference: "store://crm/api" } };
    await store.saveCredential("crm", binding, "test");
    expect(store.getState().credentialUntested).toBe("crm");
    await store.saveCredential("crm", binding, "test");
    expect(store.getState().credentialUntested).toBeNull();
    await store.saveCredential("crm", binding, "test");
    expect(store.getState().credentialUntested).toBe("crm");
    await store.editedCredential("other");
    expect(store.getState().credentialUntested).toBe("crm");
    await store.editedCredential("crm");
    expect(store.getState().credentialUntested).toBeNull();
  });

  it.each([
    ["a source failure that cannot pass", { ok: false, failure: "source", message: "Gone.", retryable: false }],
    [
      "a retryable source failure of the stored credential",
      { ok: false, failure: "source", message: "Locked.", retryable: true },
    ],
    ["a pass", { ok: true }],
  ])("a standalone Test answering %s withdraws an earlier offer to save unverified", async (_label, answer) => {
    const { store, fetchMock } = await ready();
    fetchMock.mockImplementation(async (path: string) =>
      path === "/ui/credentials/crm"
        ? Response.json({ saved: false, failure: "source", message: "Locked.", retryable: true })
        : path === "/ui/credentials/crm/test"
          ? Response.json(answer)
          : Response.json(row("crm")),
    );
    const tested = { value: "tested-secret" };
    await store.saveCredential("crm", tested, "test");
    expect(store.getState().credentialUntested).toBe("crm");
    await store.testCredential("crm");
    expect(store.getState().credentialUntested).toBeNull();
    expect(store.untestedMatches("crm", tested)).toBe(false);
    expect(store.holdUntestedCandidate("crm", tested)).toBeNull();
  });

  it("saving unverified saves exactly the tested candidate, and only while the form still matches it", async () => {
    const { store, fetchMock } = await ready();
    const bodies: unknown[] = [];
    fetchMock.mockImplementation(async (path: string, init: RequestInit) => {
      if (path !== "/ui/credentials/crm") return Response.json(row("crm"));
      const body = JSON.parse(String(init.body)) as { verify?: string };
      bodies.push(body);
      return body.verify === "test"
        ? Response.json({ saved: false, failure: "source", message: "Locked.", retryable: true })
        : Response.json({ saved: true });
    });
    const tested = {
      values: { token: "tested-secret" },
      bindings: { workspace: { source: "team", reference: "store://crm/workspace" } },
    };
    await store.saveCredential("crm", tested, "test");
    expect(store.getState().credentialUntested).toBe("crm");
    expect(store.untestedMatches("other", tested)).toBe(false);
    expect(store.untestedMatches("crm", { values: { token: "tested-secret" } })).toBe(false);
    expect(
      store.holdUntestedCandidate("crm", {
        values: { token: "tested-secret" },
        bindings: { workspace: { source: "ops", reference: "store://crm/workspace" } },
      }),
    ).toBeNull();
    expect(store.untestedMatches("crm", { ...tested, values: { token: "edited-secret" } })).toBe(false);
    const reordered = { bindings: tested.bindings, values: tested.values };
    expect(store.untestedMatches("crm", reordered)).toBe(true);
    const handle = store.holdUntestedCandidate("crm", reordered)!;
    expect(handle).not.toBeNull();
    await store.saveHeldCredential("crm", handle, "skip");
    expect(bodies).toEqual([{ ...tested, verify: "test" }, tested]);
    expect(store.getState().credentialUntested).toBeNull();
    expect(JSON.stringify(store.getState())).not.toContain("tested-secret");

    await store.saveCredential("crm", tested, "test");
    expect(store.getState().credentialUntested).toBe("crm");
    await store.withdrawUntested("crm");
    expect(store.getState()).toMatchObject({
      credentialUntested: null,
      credentialNoticeFor: "crm",
      credentialNotice: { tone: "error", message: expect.stringContaining("changed after its test") },
    });
    expect(store.holdUntestedCandidate("crm", tested)).toBeNull();
    expect(JSON.stringify(store.getState())).not.toContain("tested-secret");
  });

  it("a slow detail after admission fails only its connector; siblings publish and late data cannot undo a newer mutation", async () => {
    const { store, fetchMock, paths } = await ready();
    const pending = deferred<Response>();
    fetchMock.mockImplementation(async (path: string) =>
      path === "/ui/connectors/notes" ? pending.promise : Response.json(row(path.split("/").at(-1)!, "auth_required")),
    );
    vi.useFakeTimers();
    const full = store.loadOperatorContract();
    await vi.advanceTimersByTimeAsync(16_000);
    expect(store.getState()).toMatchObject({ admissionValid: true, contractPhase: "ready" });
    expect(store.getState().data?.connectors.find((r) => r.id === "crm")?.status).toBe("auth_required");
    pending.resolve(Response.json(row("notes")));
    await full;
    await vi.advanceTimersByTimeAsync(0);
    expect(store.getState().contract?.live.connectors.find((r) => r.id === "notes")?.status).toBe("ok");
    paths.length = 0;
    await store.saveCredential("crm", { value: "secret" });
    await vi.advanceTimersByTimeAsync(0);
    expect(paths).toEqual(["/ui/credentials/crm", "/ui/connectors/crm"]);
  });

  it("leaving a connector mid-read shows no failure, puts its status back and reads it again, while a timed-out read still fails", async () => {
    const { store, controller, fetchMock, paths } = await ready();
    const deadlines: AbortController[] = [];
    const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => {
      const deadline = new AbortController();
      deadlines.push(deadline);
      return deadline.signal;
    });
    onTestFinished(() => void timeout.mockRestore());
    const shown = () => {
      const { data, contract, connectorFailures } = store.getState();
      return {
        detail: data!.connectors.find((c) => c.id === "crm")!.status,
        live: contract!.live.connectors.find((c) => c.id === "crm")!.status,
        failure: connectorFailures.crm,
      };
    };
    vi.useFakeTimers();
    paths.length = 0;
    fetchMock.mockImplementation(untilAborted);
    const left = store.refreshConnector("crm");
    await vi.advanceTimersByTimeAsync(0);
    expect(shown()).toEqual({ detail: "loading", live: "ok", failure: undefined });
    Effect.runSync(controller.stopConnectorReads("crm"));
    await left;
    expect(shown()).toEqual({ detail: "ok", live: "ok", failure: undefined });
    fetchMock.mockImplementation(async () => Response.json(row("crm", "auth_required")));
    await vi.advanceTimersByTimeAsync(2000);
    expect(paths).toEqual(["/ui/connectors/crm", "/ui/connectors/crm"]);
    expect(shown()).toEqual({ detail: "auth_required", live: "auth_required", failure: undefined });

    fetchMock.mockImplementation(untilAborted);
    const timedOut = store.refreshConnector("crm");
    await vi.advanceTimersByTimeAsync(0);
    deadlines.at(-1)!.abort(new DOMException("The operation timed out.", "TimeoutError"));
    await timedOut;
    expect(shown()).toEqual({ detail: "error", live: "error", failure: "network" });
  });

  it("leaving during a retry of a failed read puts the browser's failure back, until a read succeeds", async () => {
    const { store, controller, fetchMock } = await ready();
    const shown = () => ({
      detail: store.getState().data!.connectors.find((c) => c.id === "crm")!.status,
      failure: store.getState().connectorFailures.crm,
    });
    const retryThenLeave = async () => {
      fetchMock.mockImplementation(untilAborted);
      const left = store.refreshConnector("crm");
      await vi.advanceTimersByTimeAsync(0);
      expect(shown()).toEqual({ detail: "loading", failure: undefined });
      Effect.runSync(controller.stopConnectorReads("crm"));
      await left;
    };
    vi.useFakeTimers();
    fetchMock.mockRejectedValue(new TypeError("Failed to fetch"));
    await store.refreshConnector("crm");
    expect(shown()).toEqual({ detail: "error", failure: "network" });
    await retryThenLeave();
    expect(shown()).toEqual({ detail: "error", failure: "network" });
    fetchMock.mockImplementation(async () => Response.json(row("crm")));
    await store.refreshConnector("crm");
    expect(shown()).toEqual({ detail: "ok", failure: undefined });
    await retryThenLeave();
    expect(shown()).toEqual({ detail: "ok", failure: undefined });
  });

  it("leaving a refresh of a healthy connector named like an object member shows no failure", async () => {
    const { store, controller, fetchMock } = await ready(["constructor"]);
    vi.useFakeTimers();
    fetchMock.mockImplementation(untilAborted);
    const left = store.refreshConnector("constructor");
    await vi.advanceTimersByTimeAsync(0);
    Effect.runSync(controller.stopConnectorReads("constructor"));
    await left;
    expect(store.getState().data!.connectors[0]!.status).toBe("ok");
    expect(Object.keys(store.getState().connectorFailures)).toEqual([]);
  });

  it("reads a connector again when opening it stops a page refresh that had replaced the first load", async () => {
    const loaded = await loadStore({ id: "a", getToken: async () => "token" });
    const { store, fetchMock, paths } = loaded;
    loaded.declare(ids);
    loaded.configMock.mockImplementation(async () => Response.json(v2(ids.map((id) => ({ id })))));
    const stored = (id: string) => {
      const base = row(id);
      return Response.json({ ...base, observedAgeMs: 1_000, overlay: { ...base.overlay, observedAgeMs: 1_000 } });
    };
    const crmStored = deferred<Response>();
    const ticketsLive = deferred<Response>();
    let stalled = true;
    fetchMock.mockImplementation(async (path: string, init: RequestInit, requested?: string) => {
      if (path === "/ui/data")
        return Response.json({ ...uiData("operator"), connectors: ids.map((id) => row(id, "loading")) });
      const id = path.split("/").at(-1)!;
      if (requested?.endsWith("?observation=stored")) return id === "crm" ? crmStored.promise : stored(id);
      if (stalled && id === "crm") return untilAborted(path, init);
      if (stalled && id === "tickets") return ticketsLive.promise;
      return Response.json(row(id));
    });
    const shown = (id: string) => {
      const { data, contract } = store.getState();
      const live = contract?.live.connectors.find((c) => c.id === id);
      return {
        detail: data?.connectors.find((c) => c.id === id)?.status,
        live: live && (live.observedAt === undefined ? "live" : "stored"),
      };
    };
    vi.useFakeTimers();
    void store.boot();
    await vi.advanceTimersByTimeAsync(0);
    expect(shown("crm")).toEqual({ detail: "loading", live: undefined });
    expect(shown("tickets")).toEqual({ detail: "ok", live: "stored" });
    void store.loadOperatorContract();
    await vi.advanceTimersByTimeAsync(0);
    expect(paths.filter((path) => path === "/ui/connectors/crm")).toHaveLength(2);
    await store.routeChanged("/connectors/crm");
    stalled = false;
    crmStored.resolve(stored("crm"));
    ticketsLive.resolve(Response.json(row("tickets")));
    await vi.advanceTimersByTimeAsync(2000);
    expect(shown("crm")).toEqual({ detail: "ok", live: "live" });
    expect(shown("tickets")).toEqual({ detail: "ok", live: "live" });
    const settled = paths.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(paths).toHaveLength(settled);
  });

  it("polls concurrent OAuth returns independently and never reads config or healthy siblings", async () => {
    const { store, fetchMock, paths } = await ready();
    let connected = false;
    fetchMock.mockImplementation(async (path: string) =>
      Response.json(
        path.startsWith("/ui/oauth/")
          ? { state: "auth_required", authorizationUrl: "https://issuer.example/consent" }
          : row(path.split("/").at(-1)!, connected ? "ok" : "auth_required"),
      ),
    );
    vi.useFakeTimers();
    await store.startOAuth("crm", "continue");
    await store.startOAuth("tickets", "continue");
    await vi.advanceTimersByTimeAsync(0);
    paths.length = 0;
    connected = true;
    await vi.advanceTimersByTimeAsync(2000);
    expect(paths.sort()).toEqual(["/ui/connectors/crm", "/ui/connectors/tickets"]);
    expect(
      store
        .getState()
        .data?.connectors.slice(0, 2)
        .map((r) => r.status),
    ).toEqual(["ok", "ok"]);
    const before = paths.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(paths).toHaveLength(before);
  });

  it.each(["identity", "sign-out", "mutation"])("fences late connector publication across %s", async (event) => {
    const { store, fetchMock, changeSession } = await ready();
    const pending = deferred<Response>();
    fetchMock.mockImplementationOnce(() => pending.promise);
    const old = store.refreshConnector("crm");
    await vi.waitFor(() => expect(fetchMock.mock.calls.at(-1)?.[0]).toBe("/ui/connectors/crm"));
    if (event === "identity") changeSession({ id: "b", getToken: async () => "b" });
    else if (event === "sign-out") store.signOut();
    else await store.saveCredential("crm", { value: "new-secret" });
    await vi.waitFor(() =>
      expect(
        event === "sign-out" ? store.getState().data === null : store.getState().data?.connectors[0]?.status === "ok",
      ).toBe(true),
    );
    pending.resolve(Response.json(row("crm", "error")));
    await old;
    if (event === "sign-out") expect(store.getState().contract).toBeNull();
    else expect(store.getState().data?.connectors[0]?.status).toBe("ok");
  });
});

it("bounds detail concurrency across the page and cancels queued work on identity exit", async () => {
  const loaded = await loadStore({ id: "a", getToken: async () => "token" });
  const ids = Array.from({ length: 16 }, (_, i) => `crm${i}`);
  loaded.declare(ids);
  const pending: Array<ReturnType<typeof deferred<Response>>> = [];
  const signals: AbortSignal[] = [];
  loaded.fetchMock.mockImplementation(async (path: string, init: RequestInit) => {
    if (path === "/ui/data")
      return Response.json({
        ...uiData("operator"),
        connectors: ids.map((id) => ({
          id,
          status: "loading",
          toolCount: 0,
          tools: [],
        })),
      });
    signals.push(init.signal as AbortSignal);
    const read = deferred<Response>();
    pending.push(read);
    return read.promise;
  });
  await loaded.store.boot();
  await vi.waitFor(() => expect(pending).toHaveLength(12));
  pending[0]!.resolve(Response.json({ id: "crm0", status: "ok", toolCount: 0, tools: [] }));
  await vi.waitFor(() => expect(pending).toHaveLength(13));
  loaded.store.signOut();
  expect(signals.every((signal) => signal.aborted)).toBe(true);
  for (const read of pending.slice(1)) read.resolve(Response.json({ status: "ok", tools: [] }));
  await vi.waitFor(() => expect(loaded.store.getState().contract).toBeNull());
  expect(pending).toHaveLength(13);
});

it("a hung connector holds one detail slot once while its siblings settle", async () => {
  const loaded = await loadStore({ id: "a", getToken: async () => "token" });
  const ids = Array.from({ length: 10 }, (_, i) => `crm${i}`);
  loaded.declare(ids);
  const hung = deferred<Response>();
  loaded.fetchMock.mockImplementation(async (path: string) => {
    if (path === "/ui/data")
      return Response.json({
        ...uiData("operator"),
        connectors: ids.map((id) => ({ id, status: "loading", toolCount: 0, tools: [] })),
      });
    const id = path.split("/").at(-1)!;
    return id === "crm0" ? hung.promise : Response.json({ id, status: "ok", toolCount: 0, tools: [] });
  });
  await loaded.store.boot();
  const reads = () => loaded.paths.filter((path) => path.startsWith("/ui/connectors/"));
  await vi.waitFor(() =>
    expect(loaded.store.getState().data?.connectors.filter((c) => c.status === "ok")).toHaveLength(9),
  );
  expect(reads()).toHaveLength(10);
  vi.useFakeTimers();
  hung.resolve(
    Response.json({
      id: "crm0",
      status: "error",
      problem: "connector_timeout",
      toolCount: 0,
      tools: [],
      overlay: { problem: "connector_timeout" },
    }),
  );
  await vi.advanceTimersByTimeAsync(60_000);
  loaded.windowListeners.get("focus")?.();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(loaded.store.getState().data?.connectors.find((c) => c.id === "crm0")?.problem).toBe("connector_timeout");
  expect(reads()).toHaveLength(10);
});

it("a newer scoped poll cannot be rolled back by a full admission already in flight", async () => {
  const loaded = await loadStore({ id: "a", getToken: async () => "token" });
  loaded.declare(["crm"]);
  let status = "auth_required";
  const row = () => ({
    id: "crm",
    status,
    oauth: true,
    tools: [],
    toolCount: 0,
    overlay: { id: "crm", status, tools: [], catalogAgeMs: null, lastCall: null },
  });
  loaded.fetchMock.mockImplementation(async (path: string) =>
    Response.json(
      path === "/ui/data"
        ? { ...uiData("operator"), connectors: [row()] }
        : path.startsWith("/ui/oauth/")
          ? { state: "auth_required", authorizationUrl: "https://issuer.example/consent" }
          : row(),
    ),
  );
  await loaded.store.boot();
  await vi.waitFor(() => expect(loaded.store.getState().contract?.live.connectors).toHaveLength(1));
  const config = deferred<Response>();
  loaded.configMock.mockImplementationOnce(() => config.promise);
  vi.useFakeTimers();
  const full = loaded.store.loadOperatorContract();
  await vi.advanceTimersByTimeAsync(0);
  await loaded.store.startOAuth("crm", "continue");
  await vi.advanceTimersByTimeAsync(0);
  status = "ok";
  await vi.advanceTimersByTimeAsync(2000);
  expect(loaded.store.getState().data?.connectors[0]?.status).toBe("ok");
  status = "error";
  config.resolve(Response.json(v2([{ id: "crm" }], [{ id: "crm", status: "auth_required" }])));
  await full;
  await vi.advanceTimersByTimeAsync(0);
  expect(loaded.store.getState().data?.connectors[0]?.status).toBe("ok");
  expect(loaded.store.getState().contract?.live.connectors[0]?.status).toBe("ok");
});

it("a late scoped observation updates the stale snapshot without confirming admission or losing poll precedence", async () => {
  const loaded = await loadStore({ id: "a", getToken: async () => "token" });
  loaded.declare(["crm"]);
  const row = (status: string) => ({
    id: "crm",
    status,
    oauth: true,
    tools: [],
    toolCount: 0,
    overlay: { id: "crm", status, tools: [], catalogAgeMs: null, lastCall: null },
  });
  loaded.fetchMock.mockImplementation(async (path: string) =>
    Response.json(
      path === "/ui/data"
        ? { ...uiData("operator"), connectors: [row("auth_required")] }
        : path.startsWith("/ui/oauth/")
          ? { state: "auth_required", authorizationUrl: "https://issuer.example/consent" }
          : row("auth_required"),
    ),
  );
  await loaded.store.boot();
  await vi.waitFor(() => expect(loaded.store.getState().contract?.live.connectors).toHaveLength(1));
  const config = deferred<Response>();
  const poll = deferred<Response>();
  loaded.configMock.mockImplementationOnce(() => config.promise);
  vi.useFakeTimers();
  const full = loaded.store.loadOperatorContract();
  await vi.advanceTimersByTimeAsync(0);
  await loaded.store.startOAuth("crm", "continue");
  await vi.advanceTimersByTimeAsync(0);
  loaded.fetchMock.mockImplementationOnce(() => poll.promise);
  await vi.advanceTimersByTimeAsync(2000);
  await vi.advanceTimersByTimeAsync(13_000);
  await full;
  expect(loaded.store.getState()).toMatchObject({ admissionValid: false, contractPhase: "error" });
  poll.resolve(Response.json(row("ok")));
  await vi.advanceTimersByTimeAsync(0);
  expect(loaded.store.getState().data?.connectors[0]?.status).toBe("ok");
  expect(loaded.store.getState()).toMatchObject({ admissionValid: false, contractPhase: "error" });
  loaded.fetchMock.mockResolvedValue(Response.json(row("auth_required")));
  config.resolve(Response.json(v2([{ id: "crm" }])));
  await vi.advanceTimersByTimeAsync(0);
  expect(loaded.store.getState()).toMatchObject({ admissionValid: true, contractPhase: "ready" });
  expect(loaded.store.getState().contract?.live.connectors[0]?.status).toBe("ok");
});
