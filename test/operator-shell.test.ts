import { Component, Router } from "@effect/ui";
import { Dialog, Tabs } from "@effect/ui-kit";
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing";
import { Locator, Scene, Story } from "@effect/ui/testing";
import { Context, Effect, Fiber, Layer, Option, Stream } from "effect";
import { describe, expect, it, vi } from "vitest";
import type { OperatorMemberConnector, OperatorUiContractV2 } from "../src/operator-ui/contract.js";
import { steadyHealth } from "../src/operator-ui/health.js";
import type { UiConnector, UiData } from "../src/operator-ui/model.js";
import {
  activityDetail,
  activityOutcomeClass,
  activityReason,
  actorLabel,
  connectorVerdict,
  filterActivity,
  formatDate,
  initialState,
  type OperatorState,
  type UiActivityEvent,
} from "../src/operator-ui/view.js";
import type { ConnectaConfigDescription, DescribedConnector } from "../src/describe-config.js";
import { configSummary, connectorSummary } from "../src/operator-ui/config-summary.js";
import { memberPage as memberPageModel } from "../src/operator-ui/member-page.js";
import { attentionItems } from "../src/operator-ui/overview.js";
import { clientSetupCommands } from "../src/operator-ui/setup-commands.js";
import { projectView, type OperatorView } from "../src/operator-ui/app/shell/operator-view.js";
import type {
  CandidateHandle,
  IssuedTokenHandle,
  OperatorControllerShape,
} from "../src/operator-ui/app/services/controller.js";
import type { AgentRow } from "../src/operator-ui/agents.js";

vi.mock("../src/operator-ui/app/config.js", () => ({
  auth: { kind: "bearer" },
  initialPage: "connections",
  mcpUrl: "https://deployment.example/mcp",
  schemePinned: false,
  titleSuffix: "Connecta",
  productName: "Connecta",
  productDescription: "One MCP endpoint.",
  brandMark: "connecta",
  TOKEN_KEY: "connecta:token",
}));

const { AccountMenu } = await import("../src/operator-ui/app/shell/account-menu.js");
const commands = await import("../src/operator-ui/app/shell/commands.js");
const { OperatorContent, operatorContentProps } = await import("../src/operator-ui/app/shell/content.js");
const { Gate, GateMessage } = await import("../src/operator-ui/app/shell/gate.js");
const { OperatorNav } = await import("../src/operator-ui/app/shell/nav.js");
const { OperatorRoute } = await import("../src/operator-ui/app/shell/routes.js");
const { OverviewPageNoDeps, overviewProjection } = await import("../src/operator-ui/app/pages/overview.js");
const { ActivityViewNoDeps, activityProjection, LoadActivity, PushSearch, RetryCollection } =
  await import("../src/operator-ui/app/pages/activity.js");
const { SettingsPageNoDeps, settingsProjection } = await import("../src/operator-ui/app/pages/settings.js");
const { CopyButton, CopyText, WaitBeforeReset } = await import("../src/operator-ui/app/components/copy-button.js");
const { ConnectorHealth } = await import("../src/operator-ui/app/services/health.js");
const endpointsPage = await import("../src/operator-ui/app/pages/endpoints.js");
const tokensPage = await import("../src/operator-ui/app/pages/tokens.js");
const { ConnectionMapView } = await import("../src/operator-ui/app/components/connection-map.js");
const { DrawMapNodes } = await import("../src/operator-ui/app/components/map-nodes.js");
const { OperatorController } = await import("../src/operator-ui/app/services/controller.js");
const { OperatorStore } = await import("../src/operator-ui/app/services/store.js");
const connectorCommands = await import("../src/operator-ui/app/pages/connector-commands.js");
const { pageProjection } = await import("../src/operator-ui/app/pages/page-data.js");
const { ConnectorsPageNoDeps } = await import("../src/operator-ui/app/pages/connectors.js");
const { ConnectorMatrix, TrackPopover } = await import("../src/operator-ui/app/pages/connector-matrix.js");
const { ConnectorDetailPageNoDeps } = await import("../src/operator-ui/app/pages/connector.js");
const { ConnectorAuthMessage, ConnectorAuthNoDeps, PrepareOAuth } =
  await import("../src/operator-ui/app/pages/connector-auth.js");
const { SubmitCredential, credentialSubmissions, readField } =
  await import("../src/operator-ui/app/components/credential-form.js");
const memberPage = await import("../src/operator-ui/app/pages/member.js");
const pendingPage = await import("../src/operator-ui/app/pages/pending.js");
const controls = await import("../src/operator-ui/app/shell/controls.js");
const { issueNavigation, navigationGeneration, trackNavigation } =
  await import("../src/operator-ui/app/shell/navigation.js");
const { memberWithNotes } = await import("./fixtures/operator-console.js");
const { TakeLandingFocus, TakeRequestedFocus } = await import("../src/operator-ui/app/components/focus.js");
const { Catalog } = await import("../src/operator-ui/app/pages/catalog.js");
const serverFixture = "./fixtures/operator-visual.js";
const { createOperatorVisualFixture } = (await import(serverFixture)) as {
  createOperatorVisualFixture: () => Promise<{
    contract: OperatorUiContractV2;
    data: UiData;
    activity: { events: UiActivityEvent[] };
  }>;
};
const fixture = await createOperatorVisualFixture();

const story = (body: Effect.Effect<void, never, import("effect").Scope.Scope>) =>
  Effect.runPromise(Effect.scoped(body));

const view = (patch: Partial<OperatorState> = {}): OperatorView =>
  projectView(
    { ...initialState("connections"), ...patch },
    { navHint: { activity: false }, account: "alice@example.com", sessionPresumed: false, clerkSignedIn: false },
  );

const route = OperatorRoute.Connectors({ search: {} });

const maintainerState = (patch: Partial<OperatorState> = {}): OperatorState => ({
  ...initialState("overview"),
  session: "ready",
  role: "maintainer",
  contract: fixture.contract,
  data: fixture.data,
  contractPhase: "ready",
  admissionValid: true,
  ...patch,
});

const memberState = (patch: Partial<OperatorState> = {}): OperatorState => ({
  ...initialState("overview"),
  session: "ready",
  role: "member",
  contract: memberWithNotes(["save"]),
  contractPhase: "ready",
  admissionValid: true,
  ...patch,
});

const overviewOf = (state: OperatorState, project = overviewProjection()) => project(state, steadyHealth(state, null));

const contentStory = (initial: OperatorView = view()) =>
  Effect.gen(function* () {
    const s = yield* Story.make(OperatorContent, { route, view: initial, overview: null, page: null });
    s.expectExact(commands.BootOperator, commands.CanonicalizeLocation)
      .resolve(commands.BootOperator, Component.noop)
      .resolve(commands.CanonicalizeLocation, Component.noop);
    return s;
  });

describe("operator content shell", () => {
  it("boots the controller and reads every source the store used to listen to", () =>
    story(
      Effect.gen(function* () {
        const s = yield* contentStory();
        expect(s.subscriptions).toEqual(expect.arrayContaining(["operatorView", "pageWrites", "hash", "visibility"]));
      }),
    ));

  it("closes page overlays and moves focus to Retry once, when recovery starts", () =>
    story(
      Effect.gen(function* () {
        const contract = { role: "maintainer", agents: [] } as unknown as OperatorState["contract"];
        const data = { connectors: [] } as unknown as OperatorState["data"];
        const s = yield* contentStory(
          view({ session: "ready", role: "maintainer", contract, data, admissionValid: true }),
        );
        const recovering = view({ session: "ready", role: "maintainer", contract: null, data, admissionValid: false });
        s.send({ _tag: "ChangedOperatorView", view: recovering, overview: null, page: null })
          .expectExact(commands.CloseForRecovery, commands.FocusRecoveryRetry)
          .resolve(commands.CloseForRecovery, Component.noop)
          .resolve(commands.FocusRecoveryRetry, Component.noop);
        expect(s.model.recovering).toBe(true);
        s.send({ _tag: "ChangedOperatorView", view: recovering, overview: null, page: null }).expectNone();
      }),
    ));

  it("spends every focus request through the focus Command, whichever page owns the content", () =>
    story(
      Effect.gen(function* () {
        const s = yield* contentStory();
        s.send({
          _tag: "ChangedOperatorView",
          view: view({ pendingFocus: "gateHeading" }),
          overview: null,
          page: null,
        })
          .expectExact(commands.FocusPendingTarget)
          .resolve(commands.FocusPendingTarget, Component.noop);
        s.send({
          _tag: "ChangedOperatorView",
          view: projectView(
            maintainerState({ page: "activity", activityPhase: "ready", pendingFocus: "activityHeading" }),
            shellFacts,
          ),
          overview: null,
          page: null,
        })
          .expectExact(commands.FocusPendingTarget)
          .resolve(commands.FocusPendingTarget, Component.noop);
        s.send({
          _tag: "ChangedOperatorView",
          view: view({ session: "gated", pendingFocus: "token" }),
          overview: null,
          page: null,
        })
          .expectExact(commands.FocusPendingTarget)
          .resolve(commands.FocusPendingTarget, Component.noop);
      }),
    ));

  it("asks for a page's collection only while that page's read is idle", () =>
    story(
      Effect.gen(function* () {
        const s = yield* contentStory();
        const tokensPage = (tokenPhase: OperatorState["tokenPhase"]) =>
          view({
            session: "ready",
            role: "maintainer",
            page: "tokens",
            tokenPhase,
            admissionValid: true,
            contractPhase: "ready",
            contract: { role: "maintainer", agents: [] } as unknown as OperatorState["contract"],
            data: { accessTokenManagement: "available" } as OperatorState["data"],
          });
        s.send({ _tag: "ChangedOperatorView", view: tokensPage("idle"), overview: null, page: null })
          .expectExact(commands.LoadPageCollections)
          .resolve(commands.LoadPageCollections, Component.noop);
        s.send({
          _tag: "ChangedOperatorView",
          view: tokensPage("loading"),
          overview: null,
          page: null,
        }).expectNone();
      }),
    ));

  it("runs every page write as its own Command, with the tab the click opened", () =>
    story(
      Effect.gen(function* () {
        const s = yield* contentStory();
        const prepared = { refused: false, tab: null } as const;
        const candidate = "candidate-1" as CandidateHandle;
        s.send({
          _tag: "RequestedPageWrite",
          request: { _tag: "StartOAuth", connector: "crm", mode: "continue", prepared },
        }).expectExact(commands.StartOAuth);
        expect(s.pending[0]!.command.args).toEqual({ connector: "crm", mode: "continue", prepared });
        s.resolve(commands.StartOAuth, Component.noop);
        s.send({
          _tag: "RequestedPageWrite",
          request: { _tag: "SaveCredential", connector: "crm", candidate, verify: "test" },
        }).expectExact(commands.SaveCredential);
        expect(s.pending[0]!.command.args).toEqual({ connector: "crm", candidate, verify: "test" });
        s.resolve(commands.SaveCredential, Component.noop);
      }),
    ));

  it("reports each route change by the canonical path the Router holds when the report runs", () =>
    story(
      Effect.gen(function* () {
        const s = yield* contentStory();
        s.send({ _tag: "ChangedRoute", route: OperatorRoute.LegacyTools({ search: {} }) }).expectExact(
          commands.ReportRoute,
          commands.CanonicalizeLocation,
        );
        s.resolve(commands.ReportRoute, Component.noop).resolve(commands.CanonicalizeLocation, Component.noop);

        const reported: Array<string> = [];
        const controller = {
          routeChanged: (readPath: () => string) => Effect.sync(() => void reported.push(readPath())),
        } as unknown as OperatorControllerShape;
        yield* Effect.gen(function* () {
          const report = yield* commands.ReportRoute;
          const router = yield* Router.Router;
          yield* report({}) as Effect.Effect<unknown>;
          const late = report({}) as Effect.Effect<unknown>;
          yield* router.navigate("/connectors/github");
          yield* report({}) as Effect.Effect<unknown>;
          yield* late;
        }).pipe(
          Effect.provide(
            commands.ReportRoute.layer.pipe(
              Layer.provideMerge(
                Layer.mergeAll(
                  Layer.succeed(OperatorController, controller),
                  Router.memory({ routes: OperatorRoute, url: "/tools" }),
                ),
              ),
            ),
          ),
        );
        expect(reported).toEqual(["/connectors", "/connectors/github", "/connectors/github"]);
      }),
    ));
});

describe("deferred history writes", () => {
  const paletteLayer = controls.OpenFromPalette.layer.pipe(
    Layer.provide(Layer.succeed(OperatorController, {} as OperatorControllerShape)),
  );
  const trackedRouter = (url: string) => {
    const memory = Router.memoryHistory(url);
    let popped = () => {};
    const browser = {
      history: { pushState() {}, replaceState() {} } as Pick<History, "pushState" | "replaceState">,
      addEventListener: (_type: "popstate", listener: () => void) => void (popped = listener),
    };
    trackNavigation(browser);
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
    return { memory, layer: Router.memory({ routes: OperatorRoute, url, history }) };
  };

  const runWith = <A, I>(
    url: string,
    layer: Layer.Layer<I, never, Router.Router>,
    body: (memory: ReturnType<typeof Router.memoryHistory>) => Effect.Effect<A, never, I | Router.Router>,
  ) => {
    const tracked = trackedRouter(url);
    return body(tracked.memory).pipe(Effect.provide(Layer.provideMerge(layer, tracked.layer)));
  };

  it("drops a palette pick for another tab once Back has run before it", () =>
    story(
      runWith("/connectors/github", paletteLayer, (memory) =>
        Effect.gen(function* () {
          const open = yield* controls.OpenFromPalette;
          const router = yield* Router.Router;
          yield* router.navigate("/connectors/github#connection");
          const pick = open({
            href: "/connectors/github#tools",
            issuedAt: issueNavigation(),
            returnTo: null,
          }) as Effect.Effect<unknown>;
          yield* router.back;
          yield* pick;
          expect(memory.entries()).toEqual(["/connectors/github", "/connectors/github#connection"]);
          expect(memory.index()).toBe(0);
        }),
      ),
    ));

  it("drops a palette pick once later navigations have returned to the address it was made on", () =>
    story(
      runWith("/connectors/github#connection", paletteLayer, (memory) =>
        Effect.gen(function* () {
          const open = yield* controls.OpenFromPalette;
          const router = yield* Router.Router;
          const pick = open({
            href: "/connectors/github#tools",
            issuedAt: issueNavigation(),
            returnTo: null,
          }) as Effect.Effect<unknown>;
          yield* router.navigate("/endpoints");
          yield* router.back;
          yield* pick;
          expect(memory.entries()).toEqual(["/connectors/github#connection", "/endpoints"]);
          expect(memory.index()).toBe(0);
        }),
      ),
    ));

  it("applies a palette pick nothing has overtaken", () =>
    story(
      runWith("/connectors/github#connection", paletteLayer, (memory) =>
        Effect.gen(function* () {
          const open = yield* controls.OpenFromPalette;
          yield* open({
            href: "/connectors/github#tools",
            issuedAt: issueNavigation(),
            returnTo: null,
          }) as Effect.Effect<unknown>;
          expect(memory.entries()).toEqual(["/connectors/github#connection", "/connectors/github#tools"]);
        }),
      ),
    ));

  it("canonicalizes the address it was issued for, and never replaces a newer entry", () =>
    story(
      Effect.gen(function* () {
        yield* runWith("/tools", commands.CanonicalizeLocation.layer, (memory) =>
          Effect.gen(function* () {
            const canonicalize = yield* commands.CanonicalizeLocation;
            yield* canonicalize({ issuedAt: navigationGeneration() }) as Effect.Effect<unknown>;
            expect(memory.entries()).toEqual(["/connectors"]);
          }),
        );
        yield* runWith("/tools", commands.CanonicalizeLocation.layer, (memory) =>
          Effect.gen(function* () {
            const canonicalize = yield* commands.CanonicalizeLocation;
            const router = yield* Router.Router;
            const late = canonicalize({ issuedAt: navigationGeneration() }) as Effect.Effect<unknown>;
            yield* router.navigate("/activity");
            yield* late;
            expect(memory.entries()).toEqual(["/tools", "/activity"]);
          }),
        );
      }),
    ));
});

describe("overview page", () => {
  it("is the content root's own component, so the shell spends its focus requests", () =>
    story(
      Effect.gen(function* () {
        const state = maintainerState({ pendingFocus: "overviewHeading" });
        const shell = { navHint: { activity: false }, account: null, sessionPresumed: false, clerkSignedIn: false };
        const overview = projectView(state, shell);
        expect(overview.content).toBe("overview");
        expect(
          projectView({ ...state, role: "member", contract: { ...fixture.contract, role: "member" } }, shell).content,
        ).toBe("member");
        for (const page of ["endpoints", "tokens"] as const) {
          expect(projectView({ ...state, page }, shell).content).toBe(page);
        }
        const pending = {
          ...state,
          session: "loading" as const,
          contract: null,
          data: null,
          contractPhase: "loading" as const,
        };
        expect(projectView(pending, { ...shell, sessionPresumed: true }).content).toBe("overview");
        expect(projectView(pending, shell).content).toBe("gate");
        const s = yield* contentStory();
        s.send({ _tag: "ChangedOperatorView", view: overview, overview: overviewOf(state), page: null })
          .expectExact(commands.FocusPendingTarget)
          .resolve(commands.FocusPendingTarget, Component.noop);
        expect(s.model.overview?._tag).toBe("Ready");
      }),
    ));

  it("holds a connector's evidence while it is read again, for the overview and the other pages alike", () =>
    story(
      Effect.gen(function* () {
        let state = maintainerState();
        const listeners = new Set<() => void>();
        const store = Layer.succeed(OperatorStore, {
          get: () => state,
          subscribe: (listener: () => void) => {
            listeners.add(listener);
            return () => void listeners.delete(listener);
          },
        } as unknown as import("../src/operator-ui/app/services/store.js").OperatorStoreShape);
        const health = Context.get(yield* Layer.build(Layer.provide(ConnectorHealth.layer, store)), ConnectorHealth);
        const publish = (next: OperatorState) => {
          state = next;
          for (const listener of listeners) listener();
        };
        const settled = health.steady(state);
        const [first] = fixture.contract.live.connectors;
        const reading = maintainerState({
          contract: {
            ...fixture.contract,
            live: {
              ...fixture.contract.live,
              connectors: fixture.contract.live.connectors.map((live) =>
                live.id === first!.id ? { ...live, status: "error" as const } : live,
              ),
            },
          },
          data: {
            ...fixture.data,
            connectors: fixture.data.connectors.map((row) =>
              row.id === first!.id ? { ...row, status: "loading" as const } : row,
            ),
          },
        });
        publish(reading);
        expect(health.steady(reading).rows[first!.id]).toBe(settled.rows[first!.id]);
        publish({ ...reading, session: "gated" });
        publish(reading);
        expect(health.steady(reading).rows[first!.id]!.live.status).toBe("error");
      }),
    ));

  it("projects loading, contract failure and a ready overview, reusing one projection until its inputs change", () => {
    const project = overviewProjection();
    const state = maintainerState();
    const steady = steadyHealth(state, null);
    const ready = project(state, steady);
    expect(ready._tag).toBe("Ready");
    expect(project({ ...state, tokenBusy: !state.tokenBusy }, steady)).toBe(ready);
    expect(project(state, steadyHealth(state, null))).not.toBe(ready);
    expect(overviewOf(maintainerState({ contract: null, data: null, contractPhase: "loading" }))._tag).toBe("Loading");
    expect(
      overviewOf(maintainerState({ contract: null, data: null, contractPhase: "error", loadFailure: "network" })),
    ).toEqual({
      _tag: "Contract",
      contract: {
        _tag: "LoadFailure",
        title: "Couldn't reach Connecta",
        body: "Your browser couldn't connect. Retry.",
      },
    });
  });

  it("renders the headline, attention list and map host, with plain links the router follows", () =>
    story(
      Effect.gen(function* () {
        const overview = overviewOf(maintainerState());
        if (overview._tag !== "Ready") throw new Error("expected a ready overview");
        const s = yield* Scene.make(OverviewPageNoDeps, { overview });
        s.expect(HtmlLocator.role("heading", { name: "Overview" }))
          .toExist()
          .expect(Locator.text("4 need attention"))
          .toExist()
          .expect(Locator.attr("data-attention", "connector:slot"))
          .toHaveText(/Empty slot needs a credential/)
          .expect(HtmlLocator.role("link", { name: "View endpoints" }))
          .toHaveAttribute("href", "/endpoints");
        expect(s.pending).toEqual([]);
      }),
    ));

  it("offers Retry for a failed configuration read", () =>
    story(
      Effect.gen(function* () {
        const overview = overviewOf(
          maintainerState({ contract: null, data: null, contractPhase: "error", loadFailure: "server" }),
        );
        const s = yield* Scene.make(OverviewPageNoDeps, { overview });
        s.expect(HtmlLocator.role("alert"))
          .toHaveText(/Couldn't reach Connecta/)
          .click(HtmlLocator.role("button", { name: "Retry" }))
          .expectExact(commands.RetryLoad)
          .resolve(commands.RetryLoad, Component.noop);
      }),
    ));

  it("copies a fix prompt and puts its label back after the copy settles", () =>
    story(
      Effect.gen(function* () {
        const props = {
          value: "prompt",
          label: "Copy fix prompt",
          className: "btn sm quiet",
          ariaLabel: "Copy fix prompt for crm",
        };
        const s = yield* Story.make(CopyButton, props);
        s.send({ _tag: "ClickedCopy" }).expectExact(CopyText.make({ value: "prompt" }));
        s.resolve(CopyText, { _tag: "SucceededCopyText" }).expectExact(WaitBeforeReset);
        expect(s.model.status).toBe("copied");
        s.resolve(WaitBeforeReset, { _tag: "CompletedWaitBeforeReset" });
        expect(s.model.status).toBe("idle");
        s.send({ _tag: "ClickedCopy" }).resolve(CopyText, { _tag: "FailedCopyText" }).expectExact(WaitBeforeReset);
        expect(s.model.status).toBe("failed");
        s.resolve(WaitBeforeReset, { _tag: "CompletedWaitBeforeReset" });
      }),
    ));

  it("keeps config order for attention rows even when it is neither alphabetical nor by severity", () => {
    const config = fixture.contract.config!;
    const byId = (id: string) => config.connectors.find((connector) => connector.id === id)!;
    const statuses: Record<string, Partial<OperatorUiContractV2["live"]["connectors"][number]>> = {
      github: { status: "auth_required", problem: "oauth_required" },
      slot: { status: "error" },
      slack: { status: "credential_required", problem: "credential_required" },
    };
    const contract: OperatorUiContractV2 = {
      ...fixture.contract,
      config: { ...config, connectors: ["github", "slot", "slack", "broken"].map(byId) },
      live: {
        ...fixture.contract.live,
        connectors: fixture.contract.live.connectors.map((row) => {
          const { problem: _problem, ...healthy } = row;
          return { ...healthy, status: "ok", ...statuses[row.id] };
        }),
      },
    };
    expect(
      attentionItems(contract)
        .filter(({ kind }) => kind === "connector")
        .map(({ key, tone }) => [key, tone]),
    ).toEqual([
      ["connector:github", "warn"],
      ["connector:slot", "danger"],
      ["connector:slack", "warn"],
    ]);
  });

  it("lists connectors needing attention in config order, keeping the server's problem beside a failed read", () => {
    const live = fixture.contract.live;
    const contract: OperatorUiContractV2 = {
      ...fixture.contract,
      live: {
        ...live,
        connectors: live.connectors.map((row) => {
          const { problem: _problem, ...healthy } = row;
          const patch: Record<string, Partial<typeof row>> = {
            github: { status: "auth_required", problem: "oauth_required" },
            slack: { status: "error", problem: "connector_unavailable" },
            slot: { status: "error" },
          };
          return { ...healthy, status: "ok", ...patch[row.id] };
        }),
      },
    };
    const signals = { github: { failed: true }, slack: { failed: true } };
    const items = attentionItems(contract, { signals }).filter(({ kind }) => kind === "connector");
    expect(items.map(({ key, tone, problem, body, fix }) => [key, tone, problem, body.split(" · ")[0], fix])).toEqual([
      [
        "connector:github",
        "warn",
        "needs authorization",
        "Details didn't load",
        { kind: "oauth_required", connectorId: "github" },
      ],
      ["connector:slack", "warn", "didn't load on this page", expect.stringMatching(/^(Affects|No endpoint)/), null],
      [
        "connector:slot",
        "danger",
        "is unavailable",
        expect.stringMatching(/^(Affects|No endpoint)/),
        { kind: "connector_unavailable", connectorId: "slot" },
      ],
    ]);
    expect(connectorVerdict({ status: "auth_required", problem: "oauth_required" }, { failed: true }).label).toBe(
      connectorVerdict({ status: "auth_required", problem: "oauth_required" }).label,
    );
    expect(connectorVerdict({ status: "error", problem: "connector_unavailable" }, { failed: true })).toEqual({
      tone: "warn",
      label: "Couldn't load",
      action: "Inspect",
    });
  });

  it("sends an agent without a working token to its pool's agent URL, never a people endpoint", () => {
    const pool = fixture.contract.pools.find(({ agentPath }) => agentPath)!;
    const contract: OperatorUiContractV2 = {
      ...fixture.contract,
      pools: fixture.contract.pools.map((entry) =>
        entry === pool ? { ...entry, humanPath: "/mcp", agentPath: "/agent/renamed" } : entry,
      ),
      agents: [
        {
          ...fixture.contract.agents[0]!,
          name: "scout",
          pools: [pool.name],
          credentialTypes: ["access_token"],
          token: { state: "none", revision: "scoutNoneRevision" },
        },
      ],
    };
    expect(attentionItems(contract, { tokensPage: true }).filter(({ kind }) => kind === "agent")).toEqual([
      {
        key: "agent:scout",
        kind: "agent",
        tone: "warn",
        subject: "scout",
        problem: "has no token",
        body: "Can't connect at /agent/renamed",
        action: { label: "Issue token", href: "/tokens", ariaLabel: "Issue a token for scout" },
        href: "/tokens",
        fix: null,
      },
    ]);
  });
});

const shellFacts = { navHint: { activity: false }, account: null, sessionPresumed: false, clerkSignedIn: false };

const locationOf = (url: string, hash = ""): import("@effect/ui").Router.Location => ({
  route: Option.getOrThrow(OperatorRoute.parse(url.replace(/[?].*$/, ""))),
  url,
  hash,
  action: "initial",
  seq: 0,
  index: 0,
});

const pageOf = (
  state: OperatorState,
  url: string,
  hash = "",
  project = pageProjection(),
  steady = steadyHealth(state, null),
) =>
  project(
    projectView(state, shellFacts).content,
    state,
    () => steady,
    locationOf(url, hash),
    () => null,
  );

const listData = (state: OperatorState, url = "/connectors") => {
  const page = pageOf(state, url);
  if (page?._tag !== "Connectors") throw new Error("expected the connector list");
  return page.data;
};

const detailData = (state: OperatorState, id: string, hash = "") => {
  const page = pageOf({ ...state, page: "connector", detailConnector: id }, `/connectors/${id}`, hash);
  if (page?._tag !== "Connector") throw new Error("expected a connector's detail");
  return page.data;
};

describe("connector pages", () => {
  it("are the content root's own components, while contracts load and once they have", () => {
    const state = maintainerState({ page: "connections" });
    expect(projectView(state, shellFacts).content).toBe("connectors");
    expect(projectView({ ...state, page: "connector" }, shellFacts).content).toBe("connector");
    const pending = {
      ...state,
      session: "loading" as const,
      contract: null,
      data: null,
      contractPhase: "loading" as const,
    };
    expect(projectView(pending, { ...shellFacts, sessionPresumed: true }).content).toBe("connectors");
    expect(projectView({ ...pending, page: "connector" }, { ...shellFacts, sessionPresumed: true }).content).toBe(
      "pending",
    );
    expect(
      projectView({ ...state, role: "member", contract: { ...fixture.contract, role: "member" } }, shellFacts).content,
    ).toBe("member");
  });

  it("spends the connector page's focus requests through the content root", () =>
    story(
      Effect.gen(function* () {
        const state = maintainerState({ page: "connections", pendingFocus: "connectionsHeading" });
        const s = yield* contentStory();
        s.send({
          _tag: "ChangedOperatorView",
          view: projectView(state, shellFacts),
          overview: null,
          page: pageOf(state, "/connectors"),
        })
          .expectExact(commands.FocusPendingTarget)
          .resolve(commands.FocusPendingTarget, Component.noop);
        expect(s.model.page?._tag).toBe("Connectors");
      }),
    ));

  it("projects the list view, the detail tab and handoff from the location, reusing one projection", () => {
    const project = pageProjection();
    const state = maintainerState({ page: "connections" });
    const steady = steadyHealth(state, null);
    const list = pageOf(state, "/connectors?view=matrix", "", project, steady);
    expect(list).toMatchObject({ _tag: "Connectors", data: { view: "matrix", refreshDisabled: false } });
    expect(pageOf({ ...state, tokenBusy: !state.tokenBusy }, "/connectors?view=matrix", "", project, steady)).toBe(
      list,
    );
    expect(pageOf(state, "/connectors", "", project, steady)).not.toBe(list);
    const detail = detailData(state, "slack", "#connection");
    expect(detail).toMatchObject({ id: "slack", tab: "connection", auth: { handoff: null, editing: false } });
    expect(detailData(state, "slack", "#nope").tab).toBe("tools");
    const detailOf = { ...state, page: "connector" as const, detailConnector: "slack" };
    const handoff = pageOf(detailOf, "/connectors/slack?h=signed", "#connection");
    expect(handoff?._tag === "Connector" && handoff.data.auth?.handoff).toBe("signed");
    const ahead = pageOf({ ...detailOf, detailConnector: "github" }, "/connectors/slack?h=signed", "#connection");
    expect(ahead).toMatchObject({ _tag: "Connector", data: { id: "github", tab: "tools", activity: null } });
    expect(ahead?._tag === "Connector" && ahead.data.auth?.handoff).toBeNull();
    expect(pageOf({ ...state, page: "settings" }, "/settings")?._tag).toBe("Settings");
  });

  it("filters the list, switches to the matrix, refreshes and links each connector for the router to follow", () =>
    story(
      Effect.gen(function* () {
        const s = yield* Scene.make(ConnectorsPageNoDeps, { data: listData(maintainerState({ page: "connections" })) });
        s.expect(HtmlLocator.role("heading", { name: "Connectors" }))
          .toExist()
          .expect(HtmlLocator.role("link", { name: "GitHub" }))
          .toExist()
          .click(HtmlLocator.role("button", { name: /^Needs attention/ }));
        s.expect(HtmlLocator.role("button", { name: /^Needs attention/ }))
          .toHaveAttribute("aria-pressed", "true")
          .expect(HtmlLocator.role("link", { name: "GitHub" }))
          .toBeAbsent()
          .click(HtmlLocator.role("button", { name: "Matrix" }))
          .expectExact(connectorCommands.ShowConnectorView.make({ view: "matrix", issuedAt: navigationGeneration() }))
          .resolve(connectorCommands.ShowConnectorView, Component.noop)
          .click(HtmlLocator.role("button", { name: "Refresh" }))
          .expectExact(connectorCommands.LoadOperatorContract)
          .resolve(connectorCommands.LoadOperatorContract, Component.noop)
          .expect(HtmlLocator.role("link", { name: "Empty slot" }))
          .toHaveAttribute("href", "/connectors/slot");
        expect(s.pending).toEqual([]);
      }),
    ));

  it("opens one matrix cell's tools in place, tracks its popover, and closes it on dismissal or recovery", () =>
    story(
      Effect.gen(function* () {
        const health = listData(maintainerState({ page: "connections" })).health;
        const rows = health.contract!.config!.connectors.map((config) => ({
          id: config.id,
          title: config.title ?? config.id,
          readOnly: config.readOnly === true,
          live: health.contract!.live.connectors.find((live) => live.id === config.id) ?? null,
        }));
        const props = { contract: health.contract!, rows, health, recovering: false };
        const s = yield* Scene.make(ConnectorMatrix, props);
        s.expect(HtmlLocator.role("table", { name: "Connectors by endpoint" })).toExist();
        const anchor = s.all(HtmlLocator.role("button", { name: /^GitHub on / }))[0]!.attrs!.id!;
        s.click(Locator.attr("id", anchor))
          .expect(Locator.attr("id", anchor))
          .toHaveAttribute("aria-expanded", "true")
          .expectMount(TrackPopover({ anchor, inline: true, placed: false }))
          .expect(HtmlLocator.role("dialog", { name: /^GitHub on / }))
          .toExist()
          .mounted(TrackPopover, { _tag: "Dismissed" });
        s.expect(HtmlLocator.role("dialog")).toBeAbsent();
      }),
    ));

  it("shows a connector's tabs from the hash, moves between them by URL, and stops its reads when it goes", () =>
    story(
      Effect.gen(function* () {
        const data = detailData(maintainerState(), "slot", "#connection");
        const s = yield* Scene.make(ConnectorDetailPageNoDeps, { data });
        expect(s.subscriptions).toContain('connectorReads:"slot"');
        s.expect(HtmlLocator.role("heading", { name: "Empty slot" }))
          .toExist()
          .expect(HtmlLocator.role("tab", { name: "Connection" }))
          .toHaveAttribute("aria-selected", "true")
          .expect(HtmlLocator.role("tab", { name: "Connection" }))
          .toHaveAttribute("data-state", "active")
          .expect(HtmlLocator.role("tab"))
          .toHaveCount(3)
          .expect(HtmlLocator.role("region", { name: "Authentication" }))
          .toExist()
          .expect(HtmlLocator.role("region", { name: "Connector configuration" }))
          .toExist()
          .expect(HtmlLocator.role("list", { name: "Empty slot setup" }))
          .toExist()
          .childEmit(Tabs, { _tag: "Selected", value: "tools", activationDirection: "left" })
          .expectExact(connectorCommands.ShowConnectorTab.make({ tab: "tools", issuedAt: navigationGeneration() }))
          .resolve(connectorCommands.ShowConnectorTab, Component.noop)
          .click(HtmlLocator.role("button", { name: "Refresh catalog" }))
          .expectExact(connectorCommands.RefreshConnector.make({ connector: "slot" }))
          .resolve(connectorCommands.RefreshConnector, Component.noop);
      }),
    ));

  it("filters a connector's tools and opens one tool's schema", () =>
    story(
      Effect.gen(function* () {
        const tools = fixture.contract.live.connectors.find((live) => live.id === "github")!.tools;
        const s = yield* Story.make(Catalog, { tools, connectorId: "github" });
        s.send({ _tag: "SelectedKind", kind: "write" }).send({ _tag: "ClickedTool", address: "github.write" });
        expect(s.model).toEqual({ query: "", kind: "write", selected: "github.write" });
        s.send({ _tag: "RequestedCloseSchema" });
        expect(s.model.selected).toBeNull();
      }),
    ));

  it("asks before removing a credential, sends the confirmed write to the content root, and backs out", () =>
    story(
      Effect.gen(function* () {
        const auth = detailData(
          maintainerState({ confirming: { connectorId: "slot", action: "credential_remove" } }),
          "slot",
        ).auth!;
        const removable = {
          ...auth,
          connector: { ...auth.connector, credential: { ...auth.connector.credential!, removable: true } },
        };
        const s = yield* Scene.make(ConnectorAuthNoDeps, removable);
        s.expectMount(TakeRequestedFocus())
          .mounted(TakeRequestedFocus)
          .expect(HtmlLocator.role("group", { name: /^Remove Empty slot's credential/ }))
          .toExist()
          .click(Locator.attr("id", "confirm-cancel-slot"))
          .expectExact(connectorCommands.CancelConfirm.make({ focus: ["remove-credential-slot", "conn-toggle-slot"] }))
          .resolve(connectorCommands.CancelConfirm, Component.noop)
          .click(
            Locator.inside(
              HtmlLocator.role("group", { name: /^Remove Empty slot's credential/ }),
              HtmlLocator.role("button", { name: "Remove" }),
            ),
          )
          .expectExact(
            connectorCommands.RequestPageWrite.make({
              request: { _tag: "RemoveCredential", connector: "slot" },
            }),
          )
          .resolve(connectorCommands.RequestPageWrite, Component.noop);
      }),
    ));

  const SOURCES = [
    { id: "team", title: "Team store", scheme: "store" },
    { id: "ops", title: "Ops store", scheme: "ops" },
  ];
  const boundSlot = (patch: Partial<NonNullable<UiConnector["credential"]>> = {}) => {
    const auth = detailData(maintainerState({ credentialEditing: "slot" }), "slot").auth!;
    return {
      ...auth,
      editing: true,
      connector: {
        ...auth.connector,
        authScope: "shared" as const,
        credential: {
          ...auth.connector.credential!,
          configured: true,
          fields: [
            {
              name: "workspace",
              label: "Workspace",
              inputType: "text" as const,
              configured: true,
              binding: { source: "team", sourceTitle: "Team store", reference: "store://crm/workspace" },
            },
            { name: "token", label: "Token", inputType: "password" as const, configured: true, lastFour: "1234" },
          ],
          secretSources: SOURCES,
          ...patch,
        },
      },
    };
  };

  it("opens a bound field on its source and reference, and switches each field between a value and a reference", () =>
    story(
      Effect.gen(function* () {
        const s = yield* Scene.make(ConnectorAuthNoDeps, boundSlot());
        const mode = (field: string, name: "Value" | "Reference") =>
          Locator.inside(
            HtmlLocator.role("group", { name: `How to supply ${field}` }),
            HtmlLocator.role("button", { name }),
          );
        s.expectMount(
          SubmitCredential({ connector: "slot", fields: ["workspace", "token"], references: { workspace: "team" } }),
        )
          .expect(mode("Workspace", "Reference"))
          .toHaveAttribute("aria-pressed", "true")
          .expect(mode("Token", "Value"))
          .toHaveAttribute("aria-pressed", "true")
          .expect(Locator.attr("id", "credential-reference-slot-0"))
          .toHaveAttribute("value", "store://crm/workspace")
          .expect(Locator.attr("id", "credential-reference-slot-0-source"))
          .toHaveText(/Team store.*Ops store/)
          .expect(Locator.attr("id", "credential-input-slot-0"))
          .toBeAbsent()
          .expect(Locator.attr("id", "credential-input-slot-1"))
          .toHaveAttribute("type", "password")
          .expect(Locator.attr("id", "credential-reference-slot-1"))
          .toBeAbsent()
          .click(mode("Token", "Reference"))
          .expectMount(
            SubmitCredential({
              connector: "slot",
              fields: ["workspace", "token"],
              references: { workspace: "team", token: "team" },
            }),
          )
          .expect(Locator.attr("id", "credential-reference-slot-1"))
          .toHaveAttribute("placeholder", "store:…")
          .expect(Locator.attr("id", "credential-input-slot-1"))
          .toBeAbsent()
          .fire(Locator.attr("id", "credential-reference-slot-1-source"), "change", {
            value: "ops",
            composing: false,
            inputType: "",
            selectionStart: null,
            selectionEnd: null,
          })
          .expectMount(
            SubmitCredential({
              connector: "slot",
              fields: ["workspace", "token"],
              references: { workspace: "team", token: "ops" },
            }),
          )
          .expect(Locator.attr("id", "credential-reference-slot-1"))
          .toHaveAttribute("placeholder", "ops:…")
          .click(mode("Workspace", "Value"))
          .expectMount(
            SubmitCredential({ connector: "slot", fields: ["workspace", "token"], references: { token: "ops" } }),
          )
          .expect(Locator.attr("id", "credential-input-slot-0"))
          .toHaveAttribute("type", "text")
          .expect(Locator.attr("id", "credential-reference-slot-0"))
          .toBeAbsent();
      }),
    ));

  it("offers no reference without configured sources, as on a personal credential", () =>
    story(
      Effect.gen(function* () {
        const s = yield* Scene.make(ConnectorAuthNoDeps, boundSlot({ secretSources: [] }));
        s.expectMount(SubmitCredential({ connector: "slot", fields: ["workspace", "token"], references: {} }))
          .expect(HtmlLocator.role("group", { name: "How to supply Workspace" }))
          .toBeAbsent()
          .expect(Locator.attr("id", "credential-reference-slot-0"))
          .toBeAbsent()
          .expect(Locator.attr("id", "credential-input-slot-0"))
          .toHaveAttribute("type", "text");
      }),
    ));

  it("starts OAuth with the tab its own click opened, and runs the write at the content root", () =>
    story(
      Effect.gen(function* () {
        const state = maintainerState();
        const auth = detailData(state, "slack").auth!;
        const props = {
          ...auth,
          connector: {
            ...auth.connector,
            oauth: true,
            status: "auth_required" as const,
            permissions: { use: true, manageSharedAuth: true, connectPersonal: false },
          },
        };
        const prepared = { refused: false, tab: null } as const;
        const s = yield* Scene.make(ConnectorAuthNoDeps, props);
        s.expectMount(PrepareOAuth({ connector: "slack", mode: "continue" }))
          .expect(HtmlLocator.role("button", { name: "Connect Slack" }))
          .toExist()
          .mounted(PrepareOAuth, prepared)
          .expectExact(
            connectorCommands.RequestPageWrite.make({
              request: { _tag: "StartOAuth", connector: "slack", mode: "continue", prepared },
            }),
          )
          .resolve(connectorCommands.RequestPageWrite, Component.noop);
      }),
    ));

  it("returns a field switched back to a reference to its own bound source, or to none when that source is gone", () =>
    story(
      Effect.gen(function* () {
        const [workspace, token] = boundSlot().connector.credential.fields!;
        const s = yield* Scene.make(
          ConnectorAuthNoDeps,
          boundSlot({
            fields: [
              { ...workspace!, binding: { source: "ops", sourceTitle: "Ops store", reference: "ops://crm/workspace" } },
              { ...token!, binding: { source: "retired", sourceTitle: null, reference: "retired://crm/token" } },
            ],
          }),
        );
        const mode = (field: string, name: "Value" | "Reference") =>
          Locator.inside(
            HtmlLocator.role("group", { name: `How to supply ${field}` }),
            HtmlLocator.role("button", { name }),
          );
        const submit = (references: Record<string, string>) =>
          SubmitCredential({ connector: "slot", fields: ["workspace", "token"], references });
        s.expectMount(submit({ workspace: "ops", token: "" }))
          .click(mode("Workspace", "Value"))
          .expectMount(submit({ token: "" }))
          .click(mode("Workspace", "Reference"))
          .expectMount(submit({ token: "", workspace: "ops" }))
          .click(mode("Token", "Value"))
          .expectMount(submit({ workspace: "ops" }))
          .click(mode("Token", "Reference"))
          .expectMount(submit({ workspace: "ops", token: "" }));
      }),
    ));
});

describe("connection map", () => {
  const overview = overviewOf(maintainerState());
  if (overview._tag !== "Ready") throw new Error("expected a ready overview");
  const { map } = overview;
  const callers = map.nodes.filter((node) => node.column === 0);

  it("lights what a hovered or focused node reaches, moves by arrow key and follows a node's link", () =>
    story(
      Effect.gen(function* () {
        const s = yield* Story.make(ConnectionMapView, { map });
        s.send({ _tag: "HoveredMapNode", id: callers[0]!.id });
        expect(s.model.hovered).toBe(callers[0]!.id);
        s.send({ _tag: "HoveredMapNode", id: null }).send({ _tag: "FocusedMapNode", id: callers[0]!.id });
        expect(s.model).toMatchObject({ focused: callers[0]!.id, current: callers[0]!.id, moveTo: null });
        s.send({ _tag: "MovedMapFocus", to: callers[1]!.id });
        expect(s.model).toMatchObject({ current: callers[1]!.id, moveTo: callers[1]!.id });
        s.send({ _tag: "FocusedMapNode", id: callers[1]!.id });
        expect(s.model.moveTo).toBeNull();
        s.send({ _tag: "FocusedMapNode", id: null });
        expect(s.model).toMatchObject({ focused: null, current: callers[1]!.id });
      }),
    ));

  it("draws its nodes through a mount with the lit set and one tab stop, and its edges and list natively", () =>
    story(
      Effect.gen(function* () {
        const s = yield* Scene.make(ConnectionMapView, { map });
        s.expectMount(DrawMapNodes({ nodes: map.nodes, lit: null, tabStop: map.nodes[0]!.id, moveTo: null }))
          .expect(HtmlLocator.role("group", { name: /^Connection map/ }))
          .toExist()
          .expect(HtmlLocator.role("list", { name: "Connections by endpoint" }))
          .toExist()
          .expect(HtmlLocator.role("list", { name: "Map legend" }))
          .toHaveText(/Healthy.*Write/);
      }),
    ));
});

const agentRow = (patch: Partial<AgentRow> = {}): AgentRow => ({
  name: "triage",
  pools: ["team"],
  credentialTypes: ["access_token"],
  slot: { name: "triage", state: "issued", issuedAt: "2026-10-15T12:00:00.000Z", revision: "r1" },
  live: true,
  blocked: null,
  lastSeenAt: null,
  actions: ["rotate", "revoke"],
  ...patch,
});

const tokensData = (patch: Partial<import("../src/operator-ui/app/pages/tokens.js").TokensData> = {}) => ({
  available: true,
  recovering: false,
  unavailable: "",
  rows: [agentRow()],
  phase: "ready" as const,
  busy: false,
  notice: null,
  confirm: null,
  issued: null,
  ...patch,
});

describe("endpoints page", () => {
  const { endpointsProjection } = endpointsPage;

  it("projects the contract state or ready rows, reusing one projection until its inputs change", () => {
    const projectRows = endpointsProjection();
    const state = maintainerState({ page: "endpoints" });
    const steady = steadyHealth(state, null);
    const ready = projectRows(state, steady);
    expect(ready._tag).toBe("Ready");
    if (ready._tag !== "Ready") return;
    expect(ready.rows.map((row) => row.key)).toContain("default");
    expect(projectRows({ ...state, tokenBusy: true }, steady)).toBe(ready);
    expect(projectRows({ ...state, contract: null, data: null, contractPhase: "loading" }, steady)._tag).toBe(
      "Contract",
    );
  });

  it("opens rows, follows a linked endpoint, and closes the setup drawer when recovery starts", () =>
    story(
      Effect.gen(function* () {
        const data = endpointsProjection()(
          maintainerState({ page: "endpoints" }),
          steadyHealth(maintainerState(), null),
        );
        const s = yield* Story.make(endpointsPage.EndpointsPageNoDeps, { data, recovering: false });
        expect(s.subscriptions).toEqual(["linkedEndpoint"]);
        s.send({ _tag: "ClickedEndpointToggle", key: "default" });
        expect(s.model.open).toEqual(["default"]);
        s.send({ _tag: "ClickedEndpointToggle", key: "default" });
        expect(s.model.open).toEqual([]);
        s.send({ _tag: "ChangedLocationHash", hash: "#pool:team" });
        expect(s.model).toMatchObject({ open: ["pool:team"], linked: "pool:team" });
        s.send({ _tag: "ChangedLocationHash", hash: "#tools" });
        expect(s.model).toMatchObject({ open: ["pool:team"], linked: null });
        s.send({ _tag: "ClickedShowMoreAccess", key: "default" });
        expect(s.model.expanded).toEqual(["default"]);
        const target = { label: "team", url: "https://deployment.example/mcp", name: "production" };
        s.send({ _tag: "ClickedSetup", target }).send({ _tag: "PickedClient", client: "codex" });
        expect(s.model).toMatchObject({ setup: target, client: "codex" });
        s.props({ data, recovering: true });
        expect(s.subscriptions).toEqual(["linkedEndpoint", "recovery"]);
        s.subscription("recovery", { _tag: "StartedRecovery" });
        expect(s.model.setup).toBeNull();
        s.send({ _tag: "ClickedRetryLoad" })
          .expectExact(endpointsPage.RetryEndpointsLoad)
          .resolve(endpointsPage.RetryEndpointsLoad, Component.noop);
      }),
    ));

  it("quotes a setup command's name and URL for a POSIX shell, and only when they need it", () => {
    const texts = (name: string, url: string) => clientSetupCommands(name, url).map(({ id, text }) => [id, text]);
    expect(texts("production", "https://connecta.example/mcp").slice(0, 2)).toEqual([
      ["claude", "claude mcp add --transport http production https://connecta.example/mcp"],
      ["codex", "codex mcp add production --url https://connecta.example/mcp"],
    ]);
    expect(texts("ada's $HOME", "https://connecta.example/agent/ada").slice(0, 2)).toEqual([
      ["claude", `claude mcp add --transport http 'ada'"'"'s $HOME' https://connecta.example/agent/ada`],
      ["codex", `codex mcp add 'ada'"'"'s $HOME' --url https://connecta.example/agent/ada`],
    ]);
    const claudeName = (name: string) =>
      clientSetupCommands(name, "https://connecta.example/mcp")[0]!.text.slice(
        "claude mcp add --transport http ".length,
        -" https://connecta.example/mcp".length,
      );
    expect(
      ["a`id`b", "$(id)", "a;id", "a&id", "a|id", "a b", "a\tb", "a\nid", "", "it's ada's"].map(claudeName),
    ).toEqual([
      "'a`id`b'",
      "'$(id)'",
      "'a;id'",
      "'a&id'",
      "'a|id'",
      "'a b'",
      "'a\tb'",
      "'a\nid'",
      "''",
      `'it'"'"'s ada'"'"'s'`,
    ]);
  });
});

describe("tokens page", () => {
  it("runs each token request as its own Command; asking and cancelling stay in the row", () =>
    story(
      Effect.gen(function* () {
        const s = yield* Story.make(tokensPage.TokensPageNoDeps, { data: tokensData() });
        s.send({ _tag: "PressedIssueToken", name: "triage" }).expectExact(
          tokensPage.IssueAgentToken.make({ name: "triage" }),
        );
        s.resolve(tokensPage.IssueAgentToken, Component.noop);
        s.send({ _tag: "ClickedConfirm" })
          .expectExact(tokensPage.ConfirmTokenAction)
          .resolve(tokensPage.ConfirmTokenAction, Component.noop);
        s.send({ _tag: "ClickedCancel", name: "triage", action: "revoke" }).expectExact(
          tokensPage.CancelTokenAction.make({ name: "triage", action: "revoke" }),
        );
        s.resolve(tokensPage.CancelTokenAction, Component.noop);
        s.send({ _tag: "ClickedRefresh" })
          .expectExact(tokensPage.LoadAccessTokens)
          .resolve(tokensPage.LoadAccessTokens, Component.noop);
      }),
    ));

  it("asks in the row with each trigger's own mount, and confirms from the question", () =>
    story(
      Effect.gen(function* () {
        const s = yield* Scene.make(tokensPage.TokensPageNoDeps, {
          data: tokensData({ confirm: { name: "triage", action: "revoke" } }),
        });
        s.expectMount(tokensPage.AskTokenQuestion({ name: "triage", action: "rotate" }))
          .expectMount(tokensPage.AskTokenQuestion({ name: "triage", action: "revoke" }))
          .expectMount(TakeRequestedFocus())
          .expect(HtmlLocator.role("group", { name: /^Revoke triage's token\?/ }))
          .toExist()
          .click(HtmlLocator.role("button", { name: /^Revoke$/ }))
          .expectExact(tokensPage.ConfirmTokenAction)
          .resolve(tokensPage.ConfirmTokenAction, Component.noop)
          .click(HtmlLocator.role("button", { name: "Cancel" }))
          .expectExact(tokensPage.CancelTokenAction.make({ name: "triage", action: "revoke" }))
          .resolve(tokensPage.CancelTokenAction, Component.noop);
      }),
    ));

  it("offers Retry only while the shell's banner doesn't own it", () =>
    story(
      Effect.gen(function* () {
        const failed = yield* Scene.make(tokensPage.TokensPageNoDeps, { data: tokensData({ phase: "error" }) });
        failed
          .click(HtmlLocator.role("button", { name: "Retry" }))
          .expectExact(tokensPage.LoadAccessTokens)
          .resolve(tokensPage.LoadAccessTokens, Component.noop);
        const recovering = yield* Scene.make(tokensPage.TokensPageNoDeps, {
          data: tokensData({ phase: "error", recovering: true }),
        });
        recovering.expect(HtmlLocator.role("button", { name: "Retry" })).toBeAbsent();
        recovering.expect(HtmlLocator.role("button", { name: "Refresh" })).toBeAbsent();
      }),
    ));
});

describe("activity and settings pages", () => {
  const shell = { navHint: { activity: false }, account: null, sessionPresumed: false, clerkSignedIn: false };
  const activityRoute = (search: Record<string, string> = {}) => OperatorRoute.Activity({ search });
  const activityState = (patch: Partial<OperatorState> = {}) =>
    maintainerState({
      page: "activity",
      data: { ...fixture.data, activityEnabled: true },
      activityPhase: "ready",
      activityEvents: fixture.activity.events,
      ...patch,
    });
  const readyActivity = (state = activityState()) => {
    const activity = activityProjection()(state);
    if (activity._tag !== "Ready") throw new Error("expected loaded activity");
    return activity;
  };

  it("are the content root's own components, so the shell spends their focus requests", () =>
    story(
      Effect.gen(function* () {
        const activity = projectView(activityState({ pendingFocus: "activityHeading" }), shell);
        expect(activity.content).toBe("activity");
        const settings = projectView(maintainerState({ page: "settings" }), shell);
        expect(settings.content).toBe("settings");
        expect(projectView({ ...activityState(), role: "member" }, shell).content).toBe("member");
        const s = yield* contentStory();
        s.send({
          _tag: "ChangedOperatorView",
          view: activity,
          overview: null,
          page: { _tag: "Activity", data: readyActivity(), route: activityRoute() },
        })
          .expectExact(commands.FocusPendingTarget)
          .resolve(commands.FocusPendingTarget, Component.noop);
        expect(s.model.page?._tag).toBe("Activity");
      }),
    ));

  it("projects activity's readability and load phases, reusing one projection until its inputs change", () => {
    const project = activityProjection();
    const state = activityState();
    const ready = project(state);
    expect(ready).toMatchObject({ _tag: "Ready", phase: "ready", more: false });
    expect(project({ ...state, tokenBusy: !state.tokenBusy })).toBe(ready);
    expect(project({ ...state, activityPhase: "loading" })).toMatchObject({ _tag: "Ready", phase: "loading" });
    expect(project({ ...state, activityCursor: "older" })).toMatchObject({ more: true });
    expect(project({ ...state, data: null })._tag).toBe("Waiting");
    expect(project({ ...state, data: null, loadFailure: "network" })).toEqual({
      _tag: "LoadFailure",
      title: "Couldn't reach Connecta",
      body: "Your browser couldn't connect. Retry.",
    });
    expect(project({ ...state, data: { ...fixture.data, activityEnabled: false } })._tag).toBe("Unavailable");
    expect(project({ ...state, admissionValid: false })._tag).toBe("Ready");
  });

  it("writes its filters to the URL as new history entries and reads through the controller", () =>
    story(
      Effect.gen(function* () {
        const route = activityRoute({ q: "read" });
        const s = yield* HtmlScene.make(ActivityViewNoDeps, {
          route,
          activity: readyActivity(activityState({ activityCursor: "older" })),
          connectorId: null,
        });
        s.expect(HtmlLocator.label("Search loaded activity"))
          .toHaveValue("read")
          .expect(HtmlLocator.role("group", { name: "Outcome" }))
          .toExist()
          .type(HtmlLocator.label("Search loaded activity"), "")
          .expectExact(PushSearch.make({ route, value: "" }))
          .resolve(PushSearch, Component.noop)
          .click(HtmlLocator.role("button", { name: "Failed" }))
          .expectExact(Router.PatchSearch.make({ route, patch: { outcome: "failed" }, history: "push", scroll: false }))
          .resolve(Router.PatchSearch, "navigated")
          .click(HtmlLocator.role("button", { name: "Refresh" }))
          .expectExact(LoadActivity.make({ reset: true }))
          .resolve(LoadActivity, Component.noop)
          .click(HtmlLocator.role("button", { name: "Load older" }))
          .expectExact(LoadActivity.make({ reset: false }))
          .resolve(LoadActivity, Component.noop);
      }),
    ));

  it("gives connector detail's Activity tab the same view, scoped to its connector and its route", () =>
    story(
      Effect.gen(function* () {
        const state = activityState();
        const data = detailData(state, "github", "#activity");
        expect(data.activity?.route).toMatchObject({ _tag: "Connector", params: { id: "github" } });
        expect(detailData(state, "github", "#tools").activity).toBeNull();
        expect(
          detailData({ ...state, data: { ...fixture.data, activityEnabled: false } }, "github", "#activity").activity,
        ).toBeNull();
        const s = yield* HtmlScene.make(ActivityViewNoDeps, {
          route: data.activity!.route,
          activity: data.activity!.data,
          connectorId: "github",
        });
        s.expect(HtmlLocator.role("heading", { name: "Activity" }))
          .toBeAbsent()
          .expect(HtmlLocator.role("group", { name: "Connector" }))
          .toBeAbsent()
          .click(HtmlLocator.role("button", { name: "Refresh" }))
          .expectExact(LoadActivity.make({ reset: true }))
          .resolve(LoadActivity, Component.noop);
      }),
    ));

  it("clears every filter but a connector tab's own, and retries a failed read", () =>
    story(
      Effect.gen(function* () {
        const route = activityRoute({ q: "no-such-call", outcome: "failed" });
        const s = yield* HtmlScene.make(ActivityViewNoDeps, {
          route,
          activity: readyActivity(),
          connectorId: "github",
        });
        s.expect(HtmlLocator.role("heading", { name: "Activity" }))
          .toBeAbsent()
          .click(HtmlLocator.role("button", { name: "Clear filters" }))
          .expectExact(
            Router.PatchSearch.make({
              route,
              patch: { q: undefined, outcome: undefined, source: undefined },
              history: "push",
              scroll: false,
            }),
          )
          .resolve(Router.PatchSearch, "navigated");
        const failed = yield* HtmlScene.make(ActivityViewNoDeps, {
          route: activityRoute(),
          activity: readyActivity(
            activityState({
              activityEvents: [],
              activityPhase: "error",
              activityNotice: { message: "The deployment returned an error. Retry, or check its log.", tone: "error" },
            }),
          ),
          connectorId: null,
        });
        failed
          .expect(HtmlLocator.role("alert"))
          .toHaveText(/Activity couldn't be loaded/)
          .click(HtmlLocator.role("button", { name: "Retry" }))
          .expectExact(RetryCollection)
          .resolve(RetryCollection, Component.noop);
      }),
    ));

  it("draws the configuration readout with nothing to edit, and offers Retry while it can't load", () =>
    story(
      Effect.gen(function* () {
        const project = settingsProjection();
        const state = maintainerState({ page: "settings" });
        const settings = project(state);
        expect(settings._tag).toBe("Ready");
        expect(project({ ...state, tokenBusy: !state.tokenBusy })).toBe(settings);
        const s = yield* HtmlScene.make(SettingsPageNoDeps, { settings });
        s.expect(HtmlLocator.role("heading", { name: "Settings" }))
          .toExist()
          .expect(HtmlLocator.role("heading", { name: "Limits" }))
          .toExist()
          .expect(Locator.text("Defined in code"))
          .toExist()
          .expect(HtmlLocator.role("textbox"))
          .toBeAbsent();
        const failed = project(
          maintainerState({
            page: "settings",
            contract: null,
            data: null,
            contractPhase: "error",
            loadFailure: "server",
          }),
        );
        const retry = yield* HtmlScene.make(SettingsPageNoDeps, { settings: failed });
        retry
          .click(HtmlLocator.role("button", { name: "Retry" }))
          .expectExact(commands.RetryLoad)
          .resolve(commands.RetryLoad, Component.noop);
      }),
    ));

  it("words an activity row: a date to the minute, an unknown caller kind as sent, and each reason once", () => {
    const event = (patch: Partial<UiActivityEvent> = {}): UiActivityEvent => ({
      occurredAt: "2026-10-15T12:34:56.000Z",
      connectorId: "github",
      toolName: "read",
      address: "github.read",
      source: "call_tool",
      outcome: "success",
      durationMs: 5,
      attempts: 1,
      ...patch,
    });
    const when = formatDate(event().occurredAt);
    expect(when).toMatch(/\d:\d\d/);
    expect(when).not.toMatch(/\d:\d\d:\d\d/);
    expect(actorLabel({ kind: "pigeon", id: "p-1", label: "Pat" })).toBe("Pat (pigeon)");
    expect(filterActivity([event({ actor: { kind: "pigeon", id: "p-1" } }), event()], "pigeon")).toHaveLength(1);
    expect(["paused", "approved", "mystery"].map(activityOutcomeClass)).toEqual(["paused", "approved", "error"]);
    expect(activityDetail(event({ source: "resume_execution" }))).toBe("Resumed program");
    expect(activityDetail(event({ friction: "auth_required", errorCode: "auth_required" }))).toBe(
      "Direct call · needed authorization",
    );
    expect(activityReason(event({ friction: "schema_retry", errorCode: "invalid_args" }))).toBe(
      "arguments didn't match the schema",
    );
    expect(activityReason(event({ errorCode: "quota_nearly_spent" }))).toBe("quota nearly spent");
  });

  it("reads Settings' limits in decimal units and whole durations, headline limits first in a fixed order", () => {
    const config = fixture.contract.config!;
    const summary = configSummary(config, fixture.contract.configSources ?? {});
    expect(summary.limits.map(({ label, value, set }) => [label, value, set])).toEqual([
      ["Tool timeout", "15 s", false],
      ["Result cap", "1 MB", true],
      ["Program timeout", "1 min", true],
      ["Catalog refresh", "10 min", true],
      ["Activity kept", "30 days", true],
      ["Calls per program", "20", false],
      ["Writes per program", "10", false],
      ["Concurrent requests", "16", false],
    ]);
    expect(summary.limits[1]).toMatchObject({ title: "1,000,000 bytes" });
    expect(
      summary.defaults.map(({ title, tiles }) => [title, tiles.map(({ label, value }) => `${label}: ${value}`)]),
    ).toEqual([
      [
        "Discovery",
        ["Concurrency: 4", "Min refresh: 0 s", "Zero-hint refresh: 0 s", "Max refresh: 1 day", "Probe timeout: 30 s"],
      ],
      ["Results", ["Stash size: 8.4 MB", "Stash entries: 64"]],
      [
        "Programs",
        [
          "Output: 4 MB",
          "Output blocks: 32",
          "Host call: 15 s",
          "Return (chars): 24,000",
          "Read route: On",
          "Concurrency: 2",
          "Queue: 8",
          "Queue wait: 5 s",
          "Retry after: 1 s",
        ],
      ],
      ["Requests", ["Queue: 32", "Queue wait: 5 s", "Retry after: 1 s", "Lifetime: 5 min", "Max body: 4.2 MB"]],
    ]);
    expect(summary.defaults[1]!.tiles[0]).toMatchObject({ title: "8,388,608 bytes" });

    const limits = structuredClone(config.limits);
    limits.calls.defaultTimeoutMs = { value: 45_000, source: "config" };
    limits.calls.maxResultBytes = { value: 24_000, source: "config" };
    limits.execute.watchdogMs = { value: 90_000, source: "config" };
    limits.discovery.probeTimeoutMs = { value: 10_000, source: "config" };
    const varied = configSummary({ ...config, limits });
    expect(varied.limits.map(({ label, value, set }) => [label, value, set])).toEqual([
      ["Tool timeout", "45 s", true],
      ["Result cap", "24 KB", true],
      ["Program timeout", "90 s", true],
      ["Catalog refresh", "10 min", true],
      ["Activity kept", "30 days", false],
      ["Calls per program", "20", false],
      ["Writes per program", "10", false],
      ["Concurrent requests", "16", false],
      ["Probe timeout", "10 s", true],
    ]);
    expect(varied.defaults.flatMap(({ tiles }) => tiles.map(({ id }) => id))).not.toContain(
      "config.limits.discovery.probeTimeoutMs",
    );
    const mapped = configSummary(config, {
      "config.limits.requests.maxQueueSize": "config",
      "config.limits.calls.maxResultBytes": "default",
    });
    expect(mapped.limits.map(({ id, set }) => [id, set])).toEqual([
      ["config.limits.calls.defaultTimeoutMs", false],
      ["config.limits.calls.maxResultBytes", false],
      ["config.limits.execute.watchdogMs", true],
      ["config.limits.discovery.catalogTtlSeconds", true],
      ["config.modules.activity.store.retentionDays", false],
      ["config.limits.execute.maxHostCalls", false],
      ["config.limits.execute.maxWrites", false],
      ["config.limits.requests.concurrency", false],
      ["config.limits.requests.maxQueueSize", true],
    ]);
  });

  it("warns about unconfigured memory storage and draws every module but the UI's own", () => {
    const config = fixture.contract.config!;
    const summary = configSummary(config);
    expect(summary.deployment.find(({ id }) => id === "storage")).toEqual({
      id: "storage",
      label: "Storage",
      value: "Memory",
    });
    expect(
      configSummary({ ...config, storage: { configured: false, kind: "memory" } }).deployment.find(
        ({ id }) => id === "storage",
      ),
    ).toEqual({ id: "storage", label: "Storage", value: "Memory · default", tone: "warn", title: "Lost on restart" });
    expect(summary.features.map(({ id, on }) => [id, on])).toEqual([
      ["vault", true],
      ["activity", true],
      ["accessTokens", true],
    ]);
    const modules = { ...config.modules, mirror: { enabled: false } };
    expect(configSummary({ ...config, modules } as ConnectaConfigDescription).features.at(-1)).toEqual({
      id: "mirror",
      label: "Mirror",
      icon: "box",
      on: false,
    });
  });

  it("draws a snapshot field Settings or a connector card does not know as a tile named from its key", () => {
    const config = fixture.contract.config!;
    const sources = fixture.contract.configSources ?? {};
    expect(configSummary(config, sources).other).toEqual([]);
    const grown = {
      ...config,
      widgets: {
        maxWidgetCount: 3,
        pollIntervalMs: 90_000,
        useOAuthPkce: true,
        mode: "fast",
        origins: ["a.example", "b.example"],
        keepDays: 1,
        capBytes: { value: 2_048, source: "config" },
        nothing: null,
      },
    } as unknown as ConnectaConfigDescription;
    expect(configSummary(grown, { ...sources, "config.widgets.maxWidgetCount": "config" }).other).toEqual([
      { id: "config.widgets.maxWidgetCount", label: "Max widget count", value: "3", set: false },
      { id: "config.widgets.pollIntervalMs", label: "Poll interval", value: "90 s", set: false },
      { id: "config.widgets.useOAuthPkce", label: "Use OAuth pkce", value: "On", set: false },
      { id: "config.widgets.mode", label: "Widgets mode", value: "fast", set: false },
      { id: "config.widgets.origins", label: "Origins", value: "a.example, b.example", set: false },
      { id: "config.widgets.keepDays", label: "Keep", value: "1 day", set: false },
      { id: "config.widgets.capBytes", label: "Cap", value: "2 KB", set: true, title: "2,048 bytes" },
      { id: "config.widgets.nothing", label: "Nothing", value: "None", set: false },
    ]);

    for (const connector of config.connectors)
      expect(
        connectorSummary(connector, sources)
          .tiles.map(({ id }) => id.slice(`config.connectors.${connector.id}.`.length))
          .filter((path) => !/^(maxResultBytes|callAdmission\.)/.test(path)),
      ).toEqual([]);
    const slot = config.connectors.find(({ id }) => id === "slot")!;
    const card = connectorSummary(slot, sources);
    expect(
      connectorSummary({ ...slot, rateCard: { perMinute: 60 } } as unknown as DescribedConnector, sources).tiles,
    ).toEqual([
      ...card.tiles,
      { id: "config.connectors.slot.rateCard.perMinute", label: "Per minute", value: "60", set: false },
    ]);
  });
});

describe("member page", () => {
  const ready = (patch: Partial<OperatorState> = {}) => memberPage.memberProjection()(memberState(patch));

  it("is the content root's own component, as is the page shown while a role is pending", () => {
    expect(projectView(memberState(), shellFacts).content).toBe("member");
    expect(projectView({ ...memberState(), contract: null, contractPhase: "loading" }, shellFacts).content).toBe(
      "member",
    );
    const loading = { ...initialState("endpoints"), session: "loading" as const };
    expect(projectView(loading, { ...shellFacts, sessionPresumed: true }).content).toBe("pending");
  });

  it("projects pending, failed and ready states, reusing one projection until its inputs change", () => {
    const project = memberPage.memberProjection();
    expect(project({ ...memberState(), contract: null, contractPhase: "loading" })).toEqual({
      _tag: "Pending",
      failed: false,
      network: false,
    });
    expect(project({ ...memberState(), contract: null, contractPhase: "error", loadFailure: "network" })).toEqual({
      _tag: "Pending",
      failed: true,
      network: true,
    });
    const state = memberState({ oauthBusy: "slack" });
    const first = project(state);
    expect(first._tag).toBe("Ready");
    expect(project({ ...state, pendingFocus: "memberHeading" })).toBe(first);
    const next = project({ ...state, oauthBusy: null });
    expect(next).not.toBe(first);
    expect(next._tag === "Ready" && next.rows.slack?.oauthBusy).toBe(false);
  });

  it("asks before taking an account away, runs each write at the content root, and backs out to its trigger", () =>
    story(
      Effect.gen(function* () {
        const s = yield* Story.make(memberPage.MemberPageNoDeps, { data: ready(), account: null });
        s.send({ _tag: "ClickedControl", connector: "slack", control: "restart" }).expectExact(
          connectorCommands.AskConfirm.make({ connector: "slack", action: "oauth_restart" }),
        );
        s.resolve(connectorCommands.AskConfirm, Component.noop);
        s.send({ _tag: "ClickedControl", connector: "notes", control: "save" }).expectExact(
          connectorCommands.EditCredential.make({ connector: "notes" }),
        );
        s.resolve(connectorCommands.EditCredential, Component.noop);
        s.send({ _tag: "ClickedControl", connector: "notes", control: "test" }).expectExact(
          connectorCommands.RequestPageWrite.make({ request: { _tag: "TestCredential", connector: "notes" } }),
        );
        s.resolve(connectorCommands.RequestPageWrite, Component.noop);
        s.send({ _tag: "ClickedConfirmDisconnect", connector: "slack" }).expectExact(
          connectorCommands.RequestPageWrite.make({ request: { _tag: "DisconnectOAuth", connector: "slack" } }),
        );
        s.resolve(connectorCommands.RequestPageWrite, Component.noop);
        s.send({ _tag: "ClickedCancelConfirm", focus: ["reconnect-slack", "memberHeading"] }).expectExact(
          connectorCommands.CancelConfirm.make({ focus: ["reconnect-slack", "memberHeading"] }),
        );
        s.resolve(connectorCommands.CancelConfirm, Component.noop);
        s.send({ _tag: "ClickedRetryLoad" })
          .expectExact(connectorCommands.RetryOperatorLoad)
          .resolve(connectorCommands.RetryOperatorLoad, Component.noop);
      }),
    ));

  it("opens a connect's tab in its own click and asks with the trigger's focus fallbacks", () =>
    story(
      Effect.gen(function* () {
        const contract = memberWithNotes(["save"]);
        const slack = contract.connectors.find((connector) => connector.id === "slack")!;
        slack.connection = { state: "auth_required", problem: "oauth_required" };
        const data = memberPage.memberProjection()(
          memberState({ contract, confirming: { connectorId: "slack", action: "oauth_disconnect" } }),
        );
        const prepared = { refused: false, tab: null } as const;
        const s = yield* Scene.make(memberPage.MemberPageNoDeps, { data, account: "alice@example.com" });
        s.expectMount(PrepareOAuth({ connector: "slack", mode: "continue" }))
          .expectMount(TakeLandingFocus())
          .expectMount(TakeRequestedFocus())
          .expect(Locator.attr("id", "memberHeading"))
          .toExist()
          .expect(Locator.attr("id", "confirm-cancel-slack"))
          .toExist()
          .mounted(PrepareOAuth, prepared)
          .expectExact(
            connectorCommands.RequestPageWrite.make({
              request: { _tag: "StartOAuth", connector: "slack", mode: "continue", prepared },
            }),
          )
          .resolve(connectorCommands.RequestPageWrite, Component.noop);
      }),
    ));

  it("opens and closes client setup for an endpoint", () =>
    story(
      Effect.gen(function* () {
        const s = yield* Story.make(memberPage.MemberPageNoDeps, { data: ready(), account: null });
        const target = { label: "team", url: "https://deployment.example/mcp", name: "connecta" };
        s.send({ _tag: "ClickedSetup", target });
        expect(s.model.setup).toEqual(target);
        s.send({ _tag: "PickedClient", client: "codex" }).send({ _tag: "RequestedCloseSetup" });
        expect(s.model).toEqual({ setup: null, client: "codex" });
      }),
    ));

  it("reads a stored credential from `clear` alone, and gives a shared connector only its name and tool count", () => {
    const notes = (actions: Array<"save" | "test" | "clear">, connection: OperatorMemberConnector["connection"]) => {
      const contract = memberWithNotes(actions);
      contract.connectors.find(({ id }) => id === "notes")!.connection = connection;
      const row = memberPageModel(contract).accounts.find(({ id }) => id === "notes")!;
      return [row.controls.map(({ label }) => label), row.summary];
    };
    expect(notes(["save", "test", "clear"], { state: "error", problem: "connector_unavailable" })).toEqual([
      ["Replace", "Test", "Clear"],
      "Saved, but not working",
    ]);
    expect(notes(["save", "clear"], { state: "credential_required", problem: "credential_mismatch" })).toEqual([
      ["Replace", "Clear"],
      "Saved credential no longer fits",
    ]);
    expect(notes(["save", "test", "clear"], { state: "ok" })).toEqual([["Replace", "Test", "Clear"], null]);
    expect(notes(["save"], { state: "ok" })).toEqual([["Add credential"], null]);
    expect(memberPageModel(memberWithNotes(["save"])).shared).toEqual([
      { id: "github", title: "GitHub", toolCount: 1 },
    ]);
    const sharedWithState = memberWithNotes(["save"]);
    sharedWithState.connectors.find(({ id }) => id === "github")!.connection = {
      state: "error",
      problem: "connector_unavailable",
    };
    expect(memberPageModel(sharedWithState).shared).toEqual([{ id: "github", title: "GitHub", toolCount: 1 }]);
  });
});

describe("pending page", () => {
  it("shows the page's heading, a skeleton while the contract loads and Retry once it fails", () =>
    story(
      Effect.gen(function* () {
        const project = pendingPage.pendingProjection();
        const loading = { ...initialState("endpoints"), session: "loading" as const };
        const first = project(loading);
        expect(first).toMatchObject({ page: "endpoints", heading: "endpointsHeading", loading: true });
        expect(project({ ...loading })).toBe(first);
        expect(project({ ...loading, page: "connector", detailConnector: "notes" })).toMatchObject({
          heading: "connectorHeading-notes",
        });
        const failed = project({ ...loading, session: "ready", contractPhase: "error" });
        expect(failed).toMatchObject({ loading: false, contract: { _tag: "Waiting", failed: true, retry: true } });
        const s = yield* Scene.make(pendingPage.PendingPageNoDeps, { data: first });
        s.expect(Locator.attr("id", "endpointsHeading"))
          .toExist()
          .expect(Locator.attr("id", "rolePending"))
          .toHaveAttribute("aria-busy", "true");
        const story = yield* Story.make(pendingPage.PendingPageNoDeps, { data: failed });
        story
          .send({ _tag: "ClickedRetryLoad" })
          .expectExact(connectorCommands.RetryOperatorLoad)
          .resolve(connectorCommands.RetryOperatorLoad, Component.noop);
      }),
    ));
});

describe("shell controls", () => {
  const props = {
    pages: ["overview", "endpoints", "activity"] as const,
    recovering: false,
    scheme: "light" as const,
  };
  const pageLabel = (value: string) => `\u0000${value}`;

  it("ranks matches by how closely they fit, keeping each group together", () => {
    expect(controls.commandScore("Activity", "act")).toBeGreaterThan(controls.commandScore("Connectors", "cts"));
    expect(controls.commandScore("Connectors", "act")).toBe(0);
    const entries = controls.paletteEntries()(maintainerState());
    expect(entries.some((entry) => entry.group === "Connectors")).toBe(true);
    expect(controls.paletteEntries()({ ...maintainerState(), session: "gated" })).toEqual([]);
    const ranked = controls.rankEntries(entries, entries[0]!.text);
    expect(ranked[0]).toBe(entries[0]);
    const groups = ranked.map((entry) => entry.group);
    expect(groups).toEqual([...groups].sort((a, b) => groups.indexOf(a) - groups.indexOf(b)));
  });

  it("opens the palette by its button or ⌘K, filters as typed and goes to a picked page with focus left to it", () =>
    story(
      Effect.gen(function* () {
        const s = yield* Story.make(controls.ShellControlsNoDeps, props);
        expect(s.subscriptions).toEqual(expect.arrayContaining(["paletteEntries"]));
        s.send({ _tag: "ClickedSearch" });
        expect(s.model).toMatchObject({ palette: true, returnFocus: true });
        const paletteReturn = controls.ReturnFocusIfLost.make({
          dialog: controls.PALETTE_DIALOG,
          fallback: controls.SEARCH_TRIGGER,
        });
        s.send({ _tag: "PressedShortcut" }).expectExact(paletteReturn);
        expect(s.model.palette).toBe(false);
        s.resolve(controls.ReturnFocusIfLost, Component.noop);
        s.send({ _tag: "PressedShortcut" })
          .expectNone()
          .send({ _tag: "UpdatedQuery", value: "act", reason: "input-change" });
        expect(s.model).toMatchObject({ palette: true, query: "act" });
        s.send({ _tag: "UpdatedQuery", value: `act${pageLabel("page:activity")}`, reason: "item-press" }).expectExact(
          controls.OpenFromPalette.make({ href: "/activity", issuedAt: navigationGeneration(), returnTo: null }),
        );
        expect(s.model).toMatchObject({ palette: false, appearance: false, returnFocus: false, query: "" });
        s.resolve(controls.OpenFromPalette, Component.noop);
      }),
    ));

  it("acts as Escape for the view already shown, and asks for the new tab if a same-path pick loses focus", () =>
    story(
      Effect.gen(function* () {
        const at = (url: string) => {
          const { href, pathname, hash } = new URL(url, "https://deployment.example");
          vi.stubGlobal("window", { location: { href, pathname, hash } });
        };
        yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllGlobals()));
        const s = yield* Story.make(controls.ShellControlsNoDeps, props);
        s.send({ _tag: "ChangedEntries", entries: controls.paletteEntries()(maintainerState()) });
        const paletteReturn = controls.ReturnFocusIfLost.make({
          dialog: controls.PALETTE_DIALOG,
          fallback: controls.SEARCH_TRIGGER,
        });

        at("/activity?q=deploy");
        s.send({ _tag: "ClickedAppearance" }).send({ _tag: "PressedShortcut" });
        s.send({ _tag: "UpdatedQuery", value: pageLabel("page:activity"), reason: "item-press" }).expectExact(
          paletteReturn,
        );
        expect(s.model).toMatchObject({ palette: false, appearance: true, returnFocus: true });
        s.resolve(controls.ReturnFocusIfLost, Component.noop);

        at("/connectors/github");
        s.send({ _tag: "PressedShortcut" })
          .send({ _tag: "UpdatedQuery", value: pageLabel("connector:github"), reason: "item-press" })
          .expectExact(paletteReturn);
        expect(s.model).toMatchObject({ palette: false, appearance: true });
        s.resolve(controls.ReturnFocusIfLost, Component.noop);

        at("/connectors/github#activity");
        s.send({ _tag: "PressedShortcut" })
          .send({ _tag: "UpdatedQuery", value: pageLabel("connector:github"), reason: "item-press" })
          .expectExact(
            controls.OpenFromPalette.make({
              href: "/connectors/github#tools",
              issuedAt: navigationGeneration(),
              returnTo: "connectorTab-tools",
            }),
          );
        expect(s.model).toMatchObject({ palette: false, appearance: false, returnFocus: false });
        s.resolve(controls.OpenFromPalette, Component.noop);
        s.send({ _tag: "SettledPalette" }).expectNone();

        s.send({ _tag: "ClickedSearch" })
          .send({ _tag: "UpdatedQuery", value: pageLabel("connector:github"), reason: "item-press" })
          .expectExact(
            controls.OpenFromPalette.make({
              href: "/connectors/github#tools",
              issuedAt: navigationGeneration(),
              returnTo: "connectorTab-tools",
            }),
          );
        expect(s.model.returnFocus).toBe(true);
        s.resolve(controls.OpenFromPalette, Component.noop);

        at("/endpoints");
        s.send({ _tag: "ClickedSearch" })
          .send({ _tag: "UpdatedQuery", value: pageLabel("connector:github"), reason: "item-press" })
          .expectExact(
            controls.OpenFromPalette.make({
              href: "/connectors/github#tools",
              issuedAt: navigationGeneration(),
              returnTo: null,
            }),
          );
        expect(s.model.returnFocus).toBe(false);
        s.resolve(controls.OpenFromPalette, Component.noop);
      }),
    ));

  it("opens Appearance from the palette once the palette has given focus back, and keeps the scheme it picks", () =>
    story(
      Effect.gen(function* () {
        const s = yield* Story.make(controls.ShellControlsNoDeps, props);
        s.send({ _tag: "ClickedSearch" })
          .send({
            _tag: "UpdatedQuery",
            value: pageLabel("appearance"),
            reason: "item-press",
          })
          .expectExact(
            controls.ReturnFocusIfLost.make({ dialog: controls.PALETTE_DIALOG, fallback: controls.SEARCH_TRIGGER }),
          );
        expect(s.model).toMatchObject({ palette: false, appearance: false, queued: true });
        s.resolve(controls.ReturnFocusIfLost, Component.noop);
        s.send({ _tag: "SettledPalette" }).expectExact(controls.AwaitFocusReturn);
        s.resolve(controls.AwaitFocusReturn, { _tag: "CompletedFocusReturn" });
        expect(s.model).toMatchObject({ appearance: true, queued: false });
        s.send({ _tag: "SelectedScheme", value: "dark" })
          .expectExact(controls.ApplyScheme.make({ scheme: "dark" }))
          .emitted({ _tag: "ChangedScheme", scheme: "dark" });
        s.resolve(controls.ApplyScheme, Component.noop);
        s.send({ _tag: "SelectedScheme", value: "sepia" }).expectNone();
      }),
    ));

  it("asks for each dialog's trigger when it closes returning focus and leaves focus lost, and keys a palette per open", () =>
    story(
      Effect.gen(function* () {
        const s = yield* Story.make(controls.ShellControlsNoDeps, props);
        s.send({ _tag: "ClickedAppearance" }).send({ _tag: "PressedShortcut" });
        expect(s.model).toMatchObject({ palette: true, appearance: true, opened: 1 });
        s.send({ _tag: "RequestedClosePalette" }).expectExact(
          controls.ReturnFocusIfLost.make({ dialog: controls.PALETTE_DIALOG, fallback: controls.SEARCH_TRIGGER }),
        );
        s.resolve(controls.ReturnFocusIfLost, Component.noop);
        expect(s.model).toMatchObject({ palette: false, appearance: true, returnFocus: true });
        s.send({ _tag: "RequestedCloseAppearance" }).expectExact(
          controls.ReturnFocusIfLost.make({
            dialog: controls.APPEARANCE_DIALOG,
            fallback: controls.APPEARANCE_TRIGGER,
          }),
        );
        s.resolve(controls.ReturnFocusIfLost, Component.noop);
        expect(s.model).toMatchObject({ appearance: false, returnFocus: true });
        s.send({ _tag: "RequestedClosePalette" }).send({ _tag: "RequestedCloseAppearance" }).expectNone();
        s.send({ _tag: "ClickedSearch" }).send({ _tag: "ClickedSearch" });
        expect(s.model.opened).toBe(2);
        s.send({ _tag: "UpdatedQuery", value: pageLabel("page:activity"), reason: "item-press" }).expectExact(
          controls.OpenFromPalette.make({ href: "/activity", issuedAt: navigationGeneration(), returnTo: null }),
        );
        s.resolve(controls.OpenFromPalette, Component.noop);
        s.send({ _tag: "PressedShortcut" }).expectNone();
        expect(s.model).toMatchObject({ palette: true, opened: 3 });
      }),
    ));

  it("closes both dialogs without returning focus when recovery starts", () =>
    story(
      Effect.gen(function* () {
        const s = yield* Story.make(controls.ShellControlsNoDeps, { ...props, recovering: true });
        expect(s.subscriptions).toEqual(expect.arrayContaining(["recovery"]));
        s.send({ _tag: "ClickedAppearance" }).send({ _tag: "PressedShortcut" });
        expect(s.model).toMatchObject({ palette: true, appearance: true });
        s.send({ _tag: "StartedRecovery" });
        expect(s.model).toMatchObject({ palette: false, appearance: false, returnFocus: false });
      }),
    ));

  it("keeps the picked scheme in the top bar, which outlives the controls", () =>
    story(
      Effect.gen(function* () {
        const s = yield* Story.make(OperatorNav, {
          view: view({ session: "ready", role: "maintainer" }),
          scheme: "light",
        });
        s.send({ _tag: "ChangedScheme", scheme: "dark" });
        expect(s.model.scheme).toBe("dark");
      }),
    ));
});

describe("secrets never enter Effect UI state", () => {
  const ISSUED = "issued-agent-secret";
  const CANDIDATE = "candidate-credential-secret";
  const serialized = (...values: unknown[]) => JSON.stringify(values);
  const KEYSTROKE = "keystroke-credential-secret";
  const typedInto = (
    scene: { readonly fire: (locator: Locator.Locator, event: string, payload?: unknown) => unknown },
    id: string,
  ): boolean => {
    try {
      scene.fire(Locator.attr("id", id), "input", { value: KEYSTROKE, composing: false, inputType: "insertText" });
      return true;
    } catch {
      return false;
    }
  };

  it("keeps an issued agent token out of the activity and settings props, and Settings carries only its summary", () =>
    story(
      Effect.gen(function* () {
        const shell = { navHint: { activity: false }, account: null, sessionPresumed: false, clerkSignedIn: false };
        const base = maintainerState({
          createdToken: ISSUED,
          createdTokenFor: "triage",
          data: { ...fixture.data, activityEnabled: true },
          activityEvents: fixture.activity.events,
          activityPhase: "ready",
        });
        const activity = activityProjection()({ ...base, page: "activity" });
        const settings = settingsProjection()({ ...base, page: "settings" });
        expect(settings._tag).toBe("Ready");
        expect(serialized(activity, settings)).not.toContain(ISSUED);
        expect(Object.keys(settings).sort()).toEqual(["_tag", "maintainers", "summary"]);
        const content = yield* contentStory();
        content.send({
          _tag: "ChangedOperatorView",
          view: projectView({ ...base, page: "settings" }, shell),
          overview: null,
          page: { _tag: "Settings", data: settings },
        });
        content.send({
          _tag: "ChangedOperatorView",
          view: projectView({ ...base, page: "activity" }, shell),
          overview: null,
          page: { _tag: "Activity", data: activity, route: OperatorRoute.Activity({ search: {} }) },
        });
        expect(serialized(content.model, content.pending)).not.toContain(ISSUED);
      }),
    ));

  it("projects an issued agent token out of both shell Models", () =>
    story(
      Effect.gen(function* () {
        const issued = view({
          session: "ready",
          role: "maintainer",
          page: "tokens",
          createdToken: ISSUED,
          createdTokenFor: "triage",
        });
        expect(serialized(issued)).not.toContain(ISSUED);
        const content = yield* contentStory();
        content.send({ _tag: "ChangedOperatorView", view: issued, overview: null, page: null });
        const nav = yield* Story.make(OperatorNav, { view: view(), scheme: "light" });
        nav.send({ _tag: "ChangedOperatorView", view: issued });
        expect(serialized(content.model, content.pending, nav.model, nav.pending)).not.toContain(ISSUED);
      }),
    ));

  it("keeps an issued agent token out of the overview's props and the content Model", () =>
    story(
      Effect.gen(function* () {
        const state = maintainerState({ createdToken: ISSUED, createdTokenFor: "triage" });
        const shell = { navHint: { activity: false }, account: null, sessionPresumed: false, clerkSignedIn: false };
        const overview = overviewOf(state);
        expect(serialized(overview)).not.toContain(ISSUED);
        const content = yield* contentStory();
        content.send({ _tag: "ChangedOperatorView", view: projectView(state, shell), overview, page: null });
        expect(content.model.overview?._tag).toBe("Ready");
        expect(serialized(content.model, content.pending)).not.toContain(ISSUED);
      }),
    ));

  it("reads a member's typed credential from the field in its own click and sends only a one-shot handle", () =>
    story(
      Effect.gen(function* () {
        const held = new Map<CandidateHandle, unknown>();
        const hold = (body: unknown) => {
          const handle = `candidate-${held.size + 1}` as CandidateHandle;
          held.set(handle, body);
          return handle;
        };
        class FakeInput {
          constructor(readonly value: string) {}
        }
        const fields: Record<string, FakeInput> = {
          "credential-input-notes-0": new FakeInput(" acme "),
          "credential-input-notes-1": new FakeInput(`  ${CANDIDATE}  `),
        };
        vi.stubGlobal("HTMLInputElement", FakeInput);
        vi.stubGlobal("document", { getElementById: (id: string) => fields[id] ?? null });
        yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllGlobals()));

        const state = memberState({ credentialEditing: "notes", createdToken: ISSUED, createdTokenFor: "triage" });
        const data = memberPage.memberProjection()(state);
        expect(serialized(data)).not.toContain(ISSUED);
        const notes = data._tag === "Ready" ? data.page.accounts.find((account) => account.id === "notes") : undefined;
        const names = notes?.manage.kind === "credential" ? notes.manage.fields!.map((field) => field.name) : [];
        expect(names).toEqual(["workspace", "token"]);

        const button = new EventTarget();
        const clicks = yield* Stream.runCollect(
          Stream.take(
            credentialSubmissions(
              button,
              hold,
              readField,
              { connector: "notes", fields: names, references: {} },
              Stream.empty,
            ),
            1,
          ),
        ).pipe(Effect.forkScoped);
        yield* Effect.yieldNow;
        button.dispatchEvent(new Event("click"));
        const [submitted] = yield* Fiber.join(clicks);
        expect(submitted).toEqual({ _tag: "Held", candidate: "candidate-1" });
        expect(held.get("candidate-1" as CandidateHandle)).toEqual({
          values: { workspace: "acme", token: CANDIDATE },
        });

        const typing = yield* Scene.make(memberPage.MemberPageNoDeps, { data, account: "alice@example.com" });
        typing
          .expectMount(SubmitCredential({ connector: "notes", fields: names, references: {} }))
          .expectMount(TakeLandingFocus());
        for (const id of ["credential-input-notes-0", "credential-input-notes-1"]) {
          typing.expect(Locator.attr("id", id)).toExist();
          expect([id, typedInto(typing, id)]).toEqual([id, false]);
        }
        expect(serialized(typing.pending, typing.props)).not.toContain(KEYSTROKE);

        const s = yield* Scene.make(memberPage.MemberPageNoDeps, { data, account: "alice@example.com" });
        s.expectMount(SubmitCredential({ connector: "notes", fields: names, references: {} }))
          .expectMount(TakeLandingFocus())
          .expect(Locator.attr("id", "credential-input-notes-1"))
          .toHaveAttribute("type", "password")
          .expect(Locator.attr("id", "credential-input-notes-1"))
          .toHaveAttribute("value", false)
          .mounted(SubmitCredential, submitted!)
          .expectExact(
            connectorCommands.RequestPageWrite.make({
              request: {
                _tag: "SaveCredential",
                connector: "notes",
                candidate: "candidate-1" as CandidateHandle,
                verify: "skip",
              },
            }),
          );
        expect(serialized(s.pending, s.props)).not.toContain(CANDIDATE);
        expect(serialized(s.pending, s.props)).not.toContain(ISSUED);
        const request = (s.pending[0]!.command.args as { request: unknown }).request;
        s.resolve(connectorCommands.RequestPageWrite, Component.noop);

        const content = yield* contentStory();
        content.send({ _tag: "RequestedPageWrite", request: request as never }).expectExact(commands.SaveCredential);
        expect(serialized(content.model, content.pending)).not.toContain(CANDIDATE);
        content.resolve(commands.SaveCredential, Component.noop);

        const fieldsOf = Object.fromEntries(
          Object.entries(memberPage.MemberMessage.cases).map(([tag, message]) => [
            tag,
            Object.keys(message.fields).sort(),
          ]),
        );
        expect(fieldsOf.HeldCredentialCandidate).toEqual(["_tag", "candidate", "connector", "verify"]);
        expect(fieldsOf.RefusedCredentialCandidate).toEqual(["_tag", "connector", "copy"]);
      }),
    ));

  it("builds the content root's props for a member from a controller holding an issued token, without it", () =>
    story(
      Effect.gen(function* () {
        const state = memberState({ createdToken: ISSUED, createdTokenFor: "triage" });
        const controller = {
          state: () => state,
          changes: Stream.empty,
          navHint: () => ({ activity: false }),
          accountLabel: () => "alice@example.com",
          sessionPresumed: () => false,
          clerkSignedIn: () => false,
          issuedTokenHandle: () => "issued-1" as IssuedTokenHandle,
        } as unknown as OperatorControllerShape;
        const props = yield* operatorContentProps.pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.succeed(OperatorController, controller),
              Layer.succeed(ConnectorHealth, { steady: (current: OperatorState) => steadyHealth(current, null) }),
              Router.memory({ routes: OperatorRoute, url: "/" }),
            ),
          ),
        );
        expect(props.view.content).toBe("member");
        expect(props.page).toMatchObject({ _tag: "Member", account: "alice@example.com", data: { _tag: "Ready" } });
        expect(serialized(props)).not.toContain(ISSUED);
        const content = yield* Story.make(OperatorContent, props);
        content
          .expectExact(commands.BootOperator, commands.CanonicalizeLocation)
          .resolve(commands.BootOperator, Component.noop)
          .resolve(commands.CanonicalizeLocation, Component.noop);
        expect(content.model.page?._tag).toBe("Member");
        expect(serialized(content.model, content.pending)).not.toContain(ISSUED);
      }),
    ));

  it("reads a typed credential in its own click and hands the connector page only an opaque handle", () =>
    story(
      Effect.gen(function* () {
        const editing = maintainerState({ credentialEditing: "slot", createdToken: ISSUED, createdTokenFor: "triage" });
        const data = detailData(editing, "slot", "#connection");
        expect(serialized(data, listData({ ...editing, page: "connections" }))).not.toContain(ISSUED);
        expect(serialized(data)).not.toContain(CANDIDATE);

        const held = new Map<CandidateHandle, unknown>();
        const hold = (body: unknown) => {
          const handle = `candidate-${held.size + 1}` as CandidateHandle;
          held.set(handle, body);
          return handle;
        };
        const typed: Record<string, string> = { "credential-input-slot": `  ${CANDIDATE}  ` };
        const button = new EventTarget();
        const clicks = yield* Stream.runCollect(
          Stream.take(
            credentialSubmissions(
              button,
              hold,
              (id) => typed[id] ?? "",
              { connector: "slot", fields: [], references: {} },
              Stream.empty,
            ),
            2,
          ),
        ).pipe(Effect.forkScoped);
        yield* Effect.yieldNow;
        button.dispatchEvent(new Event("click"));
        typed["credential-input-slot"] = "   ";
        button.dispatchEvent(new Event("click"));
        const [submitted, refused] = yield* Fiber.join(clicks);
        expect(submitted).toEqual({ _tag: "Held", candidate: "candidate-1" });
        expect(refused).toEqual({ _tag: "Refused", copy: "Paste a credential before saving." });
        expect(held.get("candidate-1" as CandidateHandle)).toEqual({ value: CANDIDATE });
        expect(serialized(submitted, refused)).not.toContain(CANDIDATE);

        const typing = yield* Scene.make(ConnectorAuthNoDeps, data.auth!);
        typing.expectMount(SubmitCredential({ connector: "slot", fields: [], references: {} }));
        typing.expect(Locator.attr("id", "credential-input-slot")).toExist();
        expect(typedInto(typing, "credential-input-slot")).toBe(false);
        expect(serialized(typing.pending, typing.props)).not.toContain(KEYSTROKE);

        const s = yield* Scene.make(ConnectorAuthNoDeps, data.auth!);
        s.expectMount(SubmitCredential({ connector: "slot", fields: [], references: {} }))
          .expect(Locator.attr("id", "credential-input-slot"))
          .toHaveAttribute("type", "password")
          .expect(Locator.attr("id", "credential-input-slot"))
          .toHaveAttribute("value", false)
          .mounted(SubmitCredential, submitted!)
          .expectExact(
            connectorCommands.RequestPageWrite.make({
              request: {
                _tag: "SaveCredential",
                connector: "slot",
                candidate: "candidate-1" as CandidateHandle,
                verify: "skip",
              },
            }),
          );
        expect(serialized(s.pending, s.props)).not.toContain(CANDIDATE);
        s.resolve(connectorCommands.RequestPageWrite, Component.noop)
          .mounted(SubmitCredential, refused!)
          .expectExact(
            connectorCommands.RefuseCredential.make({ connector: "slot", copy: "Paste a credential before saving." }),
          )
          .resolve(connectorCommands.RefuseCredential, Component.noop);

        expect(Object.keys((SubmitCredential.args as unknown as { fields: object }).fields).sort()).toEqual([
          "connector",
          "fields",
          "references",
        ]);
        const fieldsOf = Object.fromEntries(
          Object.entries(ConnectorAuthMessage.cases).map(([tag, message]) => [tag, Object.keys(message.fields).sort()]),
        );
        expect(fieldsOf.HeldCredentialCandidate).toEqual(["_tag", "candidate", "verify"]);
        expect(fieldsOf.RefusedCredentialCandidate).toEqual(["_tag", "copy"]);
        expect(fieldsOf.SwitchedCredentialField).toEqual(["_tag", "field", "source"]);
      }),
    ));

  it("holds every field of a multi-field credential and emits none of them", () =>
    story(
      Effect.gen(function* () {
        const bodies: unknown[] = [];
        const typed: Record<string, string> = {
          "credential-input-notes-0": "acme",
          "credential-input-notes-1": CANDIDATE,
        };
        const button = new EventTarget();
        const clicks = yield* Stream.runCollect(
          Stream.take(
            credentialSubmissions(
              button,
              (body) => {
                bodies.push(body);
                return "candidate-1" as CandidateHandle;
              },
              (id) => typed[id] ?? "",
              { connector: "notes", fields: ["workspace", "token"], references: {} },
              Stream.empty,
            ),
            2,
          ),
        ).pipe(Effect.forkScoped);
        yield* Effect.yieldNow;
        button.dispatchEvent(new Event("click"));
        typed["credential-input-notes-0"] = "";
        button.dispatchEvent(new Event("click"));
        const emitted = yield* Fiber.join(clicks);
        expect(emitted).toEqual([
          { _tag: "Held", candidate: "candidate-1" },
          { _tag: "Refused", copy: "Fill every field before saving." },
        ]);
        expect(bodies).toEqual([{ values: { workspace: "acme", token: CANDIDATE } }]);
        expect(serialized(emitted)).not.toContain(CANDIDATE);
      }),
    ));

  it("sends a field in reference mode as a binding beside the other fields' values", () =>
    story(
      Effect.gen(function* () {
        const bodies: unknown[] = [];
        const typed: Record<string, string> = {
          "credential-reference-notes-0": "  store://notes/workspace  ",
          "credential-input-notes-0": "ignored",
          "credential-input-notes-1": CANDIDATE,
          "credential-reference-slot": "store://crm/api",
        };
        const button = new EventTarget();
        const hold = (body: unknown) => {
          bodies.push(body);
          return `candidate-${bodies.length}` as CandidateHandle;
        };
        const submissions = (args: { connector: string; fields: string[]; references: Record<string, string> }) =>
          credentialSubmissions(button, hold, (id) => typed[id] ?? "", args, Stream.empty);
        const mixed = yield* Stream.runCollect(
          Stream.take(
            submissions({ connector: "notes", fields: ["workspace", "token"], references: { workspace: "team" } }),
            2,
          ),
        ).pipe(Effect.forkScoped);
        yield* Effect.yieldNow;
        button.dispatchEvent(new Event("click"));
        typed["credential-reference-notes-0"] = " ";
        button.dispatchEvent(new Event("click"));
        expect(yield* Fiber.join(mixed)).toEqual([
          { _tag: "Held", candidate: "candidate-1" },
          { _tag: "Refused", copy: "Fill every field before saving." },
        ]);

        const single = yield* Stream.runCollect(
          Stream.take(submissions({ connector: "slot", fields: [], references: { value: "ops" } }), 2),
        ).pipe(Effect.forkScoped);
        yield* Effect.yieldNow;
        button.dispatchEvent(new Event("click"));
        typed["credential-reference-slot"] = "";
        button.dispatchEvent(new Event("click"));
        expect(yield* Fiber.join(single)).toEqual([
          { _tag: "Held", candidate: "candidate-2" },
          { _tag: "Refused", copy: "Enter a reference before saving." },
        ]);
        expect(bodies).toEqual([
          {
            values: { token: CANDIDATE },
            bindings: { workspace: { source: "team", reference: "store://notes/workspace" } },
          },
          { binding: { source: "ops", reference: "store://crm/api" } },
        ]);
      }),
    ));

  const HANDLE = "issued-1" as IssuedTokenHandle;
  const controllerHolding = (secret: string | null) =>
    ({
      issuedTokenHandle: () => (secret ? HANDLE : null),
      issuedToken: (handle: IssuedTokenHandle) => (secret && handle === HANDLE ? secret : null),
    }) as unknown as OperatorControllerShape;

  it("passes an issued agent token to the tokens page, its dialog and its copy button only as a handle", () =>
    story(
      Effect.gen(function* () {
        const shell = { navHint: { activity: false }, account: null, sessionPresumed: false, clerkSignedIn: false };
        const project = tokensPage.tokensProjection();
        for (const action of ["issue", "rotate"] as const) {
          const state = maintainerState({
            page: "tokens",
            tokenPhase: "ready",
            createdToken: `${ISSUED}-${action}`,
            createdTokenFor: "triage",
            tokenNotice: { message: `Token ${action === "issue" ? "issued" : "rotated"} for triage.`, tone: "info" },
          });
          const data = project(state, HANDLE);
          expect(data.issued).toEqual({ handle: HANDLE, name: "triage" });
          expect(serialized(data)).not.toContain(ISSUED);
          const content = yield* contentStory();
          content.send({
            _tag: "ChangedOperatorView",
            view: projectView(state, shell),
            overview: null,
            page: { _tag: "Tokens", data },
          });
          expect(content.model.page?._tag).toBe("Tokens");
          const page = yield* Story.make(tokensPage.TokensPageNoDeps, { data });
          page.send({ _tag: "PressedIssueToken", name: "triage" });
          expect(serialized(content.model, content.pending, page.model, page.pending)).not.toContain(ISSUED);
          page.resolve(tokensPage.IssueAgentToken, Component.noop);
        }
      }),
    ));

  it("builds the content root's props on /tokens from a controller holding an issued token, with only its handle", () =>
    story(
      Effect.gen(function* () {
        const state = maintainerState({
          page: "tokens",
          tokenPhase: "ready",
          createdToken: ISSUED,
          createdTokenFor: "triage",
        });
        const controller = {
          ...controllerHolding(ISSUED),
          state: () => state,
          changes: Stream.make(state),
          navHint: () => ({ activity: false }),
          accountLabel: () => null,
          sessionPresumed: () => false,
          clerkSignedIn: () => false,
        } as unknown as OperatorControllerShape;
        const props = yield* operatorContentProps.pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.succeed(OperatorController, controller),
              Layer.succeed(ConnectorHealth, { steady: (current: OperatorState) => steadyHealth(current, null) }),
              Router.memory({ routes: OperatorRoute, url: "/tokens" }),
            ),
          ),
        );
        expect(props.view.content).toBe("tokens");
        expect(props.page).toMatchObject({ _tag: "Tokens", data: { issued: { handle: HANDLE, name: "triage" } } });
        expect(serialized(props)).not.toContain(ISSUED);
        const content = yield* Story.make(OperatorContent, props);
        content
          .expectExact(commands.BootOperator, commands.CanonicalizeLocation)
          .resolve(commands.BootOperator, Component.noop)
          .resolve(commands.CanonicalizeLocation, Component.noop);
        expect(content.model.page?._tag).toBe("Tokens");
        expect(serialized(content.model, content.pending)).not.toContain(ISSUED);
      }),
    ));

  it('shows, copies and dismisses an issued token by handle, by Escape or by "I stored it"', () =>
    story(
      Effect.gen(function* () {
        const issued = { handle: HANDLE, name: "triage" };
        const copy = yield* Story.make(tokensPage.IssuedTokenCopy, {
          handle: HANDLE,
          label: "Copy token",
          className: "btn primary",
        });
        copy.send({ _tag: "ClickedCopy" }).expectExact(tokensPage.CopyIssuedToken.make({ handle: HANDLE }));
        copy.resolve(tokensPage.CopyIssuedToken, { _tag: "SucceededCopyText" }).expectExact(WaitBeforeReset);
        expect(copy.model.status).toBe("copied");
        expect(serialized(copy.model, copy.pending)).not.toContain(ISSUED);
        copy.resolve(WaitBeforeReset, { _tag: "CompletedWaitBeforeReset" });

        const escaped = yield* Scene.make(tokensPage.IssuedTokenDialogNoDeps, { issued });
        escaped
          .expectMount(tokensPage.ShowIssuedToken({ handle: HANDLE }))
          .childEmit(Dialog, "issuedToken", { _tag: "RequestedClose", reason: "escape-key" })
          .expectExact(tokensPage.DismissIssuedToken)
          .resolve(tokensPage.DismissIssuedToken, Component.noop);
        expect(serialized(escaped.current.props, escaped.current.pending, escaped.root)).not.toContain(ISSUED);

        const stored = yield* Story.make(tokensPage.IssuedTokenDialogNoDeps, { issued });
        stored
          .send({ _tag: "RequestedCloseIssuedToken" })
          .expectExact(tokensPage.DismissIssuedToken)
          .resolve(tokensPage.DismissIssuedToken, Component.noop);
        stored.props({ issued: null });
        stored
          .send({ _tag: "ClosedIssuedToken" })
          .expectExact(tokensPage.FocusAfterIssuedToken.make({ name: "triage" }))
          .resolve(tokensPage.FocusAfterIssuedToken, Component.noop);
        stored.send({ _tag: "ClosedIssuedToken" }).expectNone();
        expect(serialized(stored.model, stored.pending)).not.toContain(ISSUED);
      }),
    ));

  it("reads the issued token from the controller only inside the copy Command, and refuses a stale handle", async () => {
    const written: string[] = [];
    vi.stubGlobal("navigator", { clipboard: { writeText: async (value: string) => void written.push(value) } });
    try {
      const copyWith = (secret: string | null, handle: IssuedTokenHandle) =>
        Effect.runPromise(
          Effect.provide(
            tokensPage.CopyIssuedToken.make({ handle }).effect,
            Layer.provide(
              tokensPage.CopyIssuedToken.layer,
              Layer.succeed(OperatorController, controllerHolding(secret)),
            ),
          ),
        );
      expect(await copyWith(ISSUED, HANDLE)).toEqual({ _tag: "SucceededCopyText" });
      expect(written).toEqual([ISSUED]);
      expect(await copyWith(ISSUED, "issued-2" as IssuedTokenHandle)).toEqual({ _tag: "FailedCopyText" });
      expect(await copyWith(null, HANDLE)).toEqual({ _tag: "FailedCopyText" });
      expect(written).toEqual([ISSUED]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("keeps the typed bearer token in the field: the gate has no Model and no message that carries it", () =>
    story(
      Effect.gen(function* () {
        const s = yield* Story.make(Gate, { view: view({ session: "gated" }) });
        expect(s.model).toBeNull();
        for (const [tag, message] of Object.entries(GateMessage.cases)) {
          expect([tag, Object.keys(message.fields)]).toEqual([tag, ["_tag"]]);
        }
        s.send({ _tag: "ClickedRetry" }).expectExact(commands.RetryLoad).resolve(commands.RetryLoad, Component.noop);
      }),
    ));
});

describe("top bar", () => {
  it("forgets a bearer session when its owner asks for the session action", () =>
    story(
      Effect.gen(function* () {
        const s = yield* Story.make(OperatorNav, {
          view: view({ session: "ready", role: "maintainer" }),
          scheme: "light",
        });
        s.send({ _tag: "RequestedSessionActionAccount" })
          .expectExact(commands.ForgetBearer)
          .resolve(commands.ForgetBearer, Component.noop);
      }),
    ));

  it("opens and closes the account menu and asks its owner for the session action", () =>
    story(
      Effect.gen(function* () {
        const s = yield* Story.make(AccountMenu, {
          account: "alice@example.com",
          role: "Maintainer, signed in with a bearer token",
          action: "changeToken",
        });
        s.send({ _tag: "ClickedTrigger" });
        expect(s.model.open).toBe(true);
        s.send({ _tag: "CompletedTrackOutside" });
        expect(s.model.open).toBe(false);
        s.send({ _tag: "ClickedSessionAction" }).emitted({ _tag: "RequestedSessionAction" });
      }),
    ));
});
