import { appReaches, appRequestOrigin, configuredAppOrigins } from "../app-origin.js";
import { accountRestrictionOf } from "../oauth-account.js";
import { storedAuthObservation } from "../auth/stored-observation.js";
import { agentDescriptions } from "../agent-description.js";
import { readAgentAdmissions } from "../agent-observation.js";
import { activityEventVisible } from "./activity-disclosure.js";
import { routeActivityContext } from "./activity-context.js";
import { actorKey, principalActor, resolveActorLabels } from "./actor-labels.js";
import { bindActivityRequest } from "../activity-request.js";
import { AGENT_NAMESPACE } from "../agent-identity.js";
import { configValuePaths } from "../config-value-sources.js";
import { Deferred, Effect } from "effect";
import type { ActivityOutcome, ActivityPage, ActivityRequestContext } from "../activity.js";
import type { ConnectorAccess } from "../connector-access.js";
import { credentialTestRule, storedCredentialShape } from "../credential-rules.js";
import { describedTools } from "../described.js";
import { resolveDiscoveryConcurrency } from "../concurrency.js";
import { identityStorageKey } from "../identity.js";
import type {
  OperatorAgent,
  OperatorConnections,
  OperatorDelegatedConnector,
  OperatorConnectorOverlay,
  OperatorConnectorPoolCell,
  OperatorGrant,
  OperatorMember,
  OperatorMemberConnector,
  OperatorMemberManage,
  OperatorPoolV2,
  OperatorRunsAs,
  OperatorUiContractV2,
} from "../operator-ui/contract.js";
import { oauthConnectUnavailable } from "../oauth-handoff.js";
import { failureRecord, logFailure, recordedToolName } from "../operator-record.js";
import type { RegistryView } from "../registry.js";
import { closeScope } from "../runtime/connector-scope.js";
import { withDeadlineEffect } from "../runtime/run.js";
import type { Connector, ConnectorStatus, IdentityReference, ToolDef } from "../types.js";
import { uiProblemFor } from "../ui.js";
import { mappedAddress } from "../workspace-address.js";
import { type SubjectMapping, workspaceSubjectOf } from "../workspace-subject.js";
import {
  authorized,
  authorizedPerson,
  managementRegistry,
  operatorViewer,
  operatorViewerKey,
  refuse,
  scopeFor,
  serveOperator,
  type Answer,
  type Authorized,
} from "./operator.js";
import { isMaintainer, type ResolvedPool } from "../membership.js";
import {
  admitsMaintainer,
  mayManageConnector,
  personPool,
  privateJson,
  readsActivity,
  type RouteContext,
  isSameOrigin,
} from "./shared.js";

const cachedMaintainers = new WeakSet<RouteContext>();
const cachedMode = (context: RouteContext) => context.url.searchParams.get("live") === "cached";

const attempt = <A>(operation: () => Promise<A>) => Effect.tryPromise({ try: operation, catch: (error) => error });
const validName = (name: string) => recordedToolName({ name }) === name;
const classified = (tool: { classification?: string }) =>
  tool.classification === "read" ? ("read" as const) : ("write" as const);

function grants(access: ConnectorAccess, ids: readonly string[]): OperatorGrant[] {
  return ids
    .filter((id) => access.connectorIds === "all" || access.connectorIds.includes(id))
    .map((connectorId) => {
      const tools = access.toolAccess?.get(connectorId);
      return {
        connectorId,
        tools: tools ? [...tools].filter(validName).map((name) => ({ name, requireReadOnly: false })) : "all",
      };
    });
}

const writeAddresses = (access: ConnectorAccess, ids: readonly string[]): string[] =>
  [...(access.writes ?? [])].flatMap(([id, tools]) =>
    ids.includes(id) ? [...tools].filter(validName).map((tool) => `${id}.${tool}`) : [],
  );

const readOnlyConnectorIds = (access: ConnectorAccess, ids: readonly string[]): string[] =>
  [...(access.readOnlyConnectors ?? [])].filter((id) => ids.includes(id));

const servesConnector = (pool: ResolvedPool, id: string) =>
  pool.access.connectorIds === "all" || pool.access.connectorIds.includes(id);

const humansOf = (pool: ResolvedPool): IdentityReference[] =>
  pool.members.flatMap((member) => (member.kind === "human" ? [{ namespace: member.namespace, id: member.id }] : []));

const referenceKey = (reference: IdentityReference) => JSON.stringify([reference.namespace, reference.id]);

function probe<A>(
  context: RouteContext,
  registry: RegistryView,
  connector: Connector,
  scope: object,
  work: (signal: AbortSignal) => Effect.Effect<A, unknown>,
  fallback: () => A,
): Effect.Effect<A> {
  const { opts, baseUrl, request, defer } = context;
  return withDeadlineEffect(work, {
    timeoutMs: opts.config.discovery.probeTimeoutMs,
    signal: request.signal,
    timeoutError: new Error("Operator config observation timed out."),
  }).pipe(
    Effect.catchDefect((defect) => Effect.fail(defect)),
    Effect.catch(() => Effect.sync(fallback)),
    Effect.ensuring(
      Effect.suspend(() => closeScope(connector, registry.contextFor(connector.id, baseUrl, scope), defer)),
    ),
  );
}

function bounded<A, B, E = never>(
  context: RouteContext,
  read: () => Effect.Effect<A, unknown>,
  fallback: (error: unknown) => Effect.Effect<B, E>,
): Effect.Effect<A | B, E> {
  return withDeadlineEffect(() => read(), {
    timeoutMs: cachedMaintainers.has(context) ? 500 : context.opts.config.discovery.probeTimeoutMs,
    signal: context.request.signal,
    timeoutError: new Error("Operator config read timed out."),
  }).pipe(
    Effect.catchDefect((defect) => Effect.fail(defect)),
    Effect.catch(fallback),
  );
}

function requestScope(activity: ActivityRequestContext | undefined): object {
  const scope = {};
  if (activity) bindActivityRequest(scope, activity);
  return scope;
}

function observed(
  context: RouteContext,
  registry: RegistryView,
  connector: Connector,
  scope: object,
  signal: AbortSignal,
): Effect.Effect<{ status: ConnectorStatus; drift: boolean; tools: ToolDef[]; catalogFailed: boolean }, unknown> {
  const { baseUrl, defer } = context;
  const id = connector.id;
  return Effect.gen(function* () {
    const drift = yield* attempt(() => registry.credentialDriftFor(id));
    const status = drift
      ? { state: "auth_required" as const }
      : yield* attempt(() => registry.statusFor(id, baseUrl, scope, { signal, ...(defer ? { defer } : {}) }));
    let catalogFailed = false;
    const tools =
      status.state === "ok"
        ? yield* attempt(() => registry.getTools(id, baseUrl, scope, { signal, ...(defer ? { defer } : {}) })).pipe(
            Effect.catch(() => {
              catalogFailed = true;
              return Effect.succeed<ToolDef[]>([]);
            }),
          )
        : [];
    return { status, drift: Boolean(drift), tools, catalogFailed };
  });
}

function observe(
  context: RouteContext,
  registry: RegistryView,
  connector: Connector,
  activity: ActivityRequestContext | undefined,
): Effect.Effect<OperatorConnectorOverlay> {
  const scope = requestScope(activity);
  const id = connector.id;
  return probe(
    context,
    registry,
    connector,
    scope,
    (signal) =>
      Effect.map(
        observed(context, registry, connector, scope, signal),
        ({ status, drift, tools, catalogFailed }): OperatorConnectorOverlay => {
          const problem = uiProblemFor(connector, status.state, { credentialDrift: drift, catalogFailed });
          return {
            id,
            status: status.state,
            ...(status.registrationPath ? { auth: { registrationPath: status.registrationPath } } : {}),
            ...(status.state === "ok" && status.account !== undefined ? { account: status.account } : {}),
            ...(problem ? { problem } : {}),
            tools: describedTools(tools).map((tool) => {
              const name = recordedToolName(tool);
              return { ...tool, name, address: `${id}.${name}`, classification: classified(tool) };
            }),
            catalogAgeMs: registry.catalogAgeMs(id),
            lastCall: null,
          };
        },
      ),
    (): OperatorConnectorOverlay => ({
      id,
      status: "error",
      problem: "connector_unavailable",
      tools: [],
      catalogAgeMs: registry.catalogAgeMs(id),
      lastCall: null,
    }),
  );
}

const OUTCOMES: ReadonlySet<ActivityOutcome> = new Set([
  "success",
  "error",
  "timeout",
  "cancelled",
  "paused",
  "approved",
]);
const CONNECTOR_SCAN_CONCURRENCY = 8;
const isTimestamp = (value: string) =>
  /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value) && Number.isFinite(Date.parse(value));

/**
 * Bounded reads of recent activity fill each row's last call, from that
 * connector's own rows, and each declared agent's `lastSeenAt`, from the
 * shared history, using only rows this maintainer may see. Agent rows are
 * recorded under the access-token directory with the agent's name.
 */
export function scanOperatorActivity(
  context: RouteContext,
  authz: Authorized,
  registry: RegistryView,
  rows: OperatorConnectorOverlay[],
  agents: readonly OperatorAgent[],
  admissions: Effect.Effect<ReadonlyMap<string, string>> = Effect.succeed(new Map()),
): Effect.Effect<OperatorUiContractV2["live"]["activity"]> {
  const activity = context.opts.config.activity;
  if (!activity?.store.list) return Effect.succeed("unconfigured");
  if (!readsActivity(context.opts, authz)) return Effect.succeed("forbidden");
  return Effect.gen(function* () {
    const permitted = activity.readGate
      ? yield* bounded(
          context,
          () => attempt(async () => (await activity.readGate!(authz.actor)) === true),
          () => Effect.succeed(false),
        )
      : true;
    if (!permitted) return "forbidden" as const;
    const byId = new Map(rows.map((row) => [row.id, row]));
    const byAgent = new Map(agents.map((agent) => [agent.name, agent]));
    let fallback: { events: ActivityPage["events"]; cursor: string | undefined } | undefined;
    const fallbackChosen = yield* Deferred.make<void>();
    const visible = (event: ActivityPage["events"][number]) =>
      isTimestamp(event.occurredAt) && activityEventVisible(context, authz, registry, event);
    const visitCall = (event: ActivityPage["events"][number]): boolean => {
      const row = event.kind === undefined && OUTCOMES.has(event.outcome) ? byId.get(event.connectorId) : undefined;
      if (!row || !visible(event)) return false;
      if (!row.lastCall || event.occurredAt > row.lastCall.at)
        row.lastCall = { at: event.occurredAt, outcome: event.outcome };
      return true;
    };
    const visitAgent = (event: ActivityPage["events"][number]): boolean => {
      const agent =
        (event.actor.kind === "access_token" || event.actor.kind === "vercel_oidc") &&
        event.actor.namespace === AGENT_NAMESPACE &&
        event.actor.id
          ? byAgent.get(event.actor.id)
          : undefined;
      if (!agent || !visible(event)) return false;
      if (!agent.lastSeenAt || event.occurredAt > agent.lastSeenAt) agent.lastSeenAt = event.occurredAt;
      return true;
    };
    const pages = (
      connectorId: string | undefined,
      answered: (event: ActivityPage["events"][number]) => boolean,
      first?: { events: ActivityPage["events"]; cursor: string | undefined },
    ): Effect.Effect<void, unknown> =>
      Effect.gen(function* () {
        let cursor = first?.cursor;
        const seen = new Set<string>();
        if (first) {
          if (first.events.map(answered).some(Boolean) || !cursor) return;
          seen.add(cursor);
        }
        for (let pageIndex = first ? 1 : 0; pageIndex < 10; pageIndex++) {
          if (connectorId !== undefined && fallback) return;
          const page = yield* attempt(() =>
            activity.store.list!({
              limit: 100,
              ...(cursor ? { cursor } : {}),
              ...(connectorId !== undefined ? { connectorId } : {}),
            }),
          );
          const events = page.events.slice(0, 100);
          if (connectorId !== undefined && events.some((event) => event.connectorId !== connectorId)) {
            if (fallback) return;
            fallback = { events, cursor: page.nextCursor };
            return yield* Deferred.succeed(fallbackChosen, undefined);
          }
          let done = false;
          for (const event of events) if (answered(event)) done = true;
          cursor = page.nextCursor;
          if (done || !cursor || seen.has(cursor)) return;
          seen.add(cursor);
        }
      });
    const unseen = new Set(byAgent.keys());
    const calls = bounded(
      context,
      () =>
        Effect.gen(function* () {
          yield* Effect.forEach(
            rows,
            (row) => Effect.raceFirst(pages(row.id, visitCall), Deferred.await(fallbackChosen)),
            { concurrency: CONNECTOR_SCAN_CONCURRENCY, discard: true },
          );
          if (fallback) yield* pages(undefined, (event) => (visitCall(event), false), fallback);
          return true;
        }),
      () =>
        Effect.sync(() => {
          for (const row of rows) row.lastCall = null;
          return false;
        }),
    );
    const seen = Effect.gen(function* () {
      for (const name of (yield* admissions).keys()) unseen.delete(name);
      return yield* bounded(
        context,
        () =>
          Effect.as(
            pages(undefined, (event) => {
              if (visitAgent(event) && event.actor.id) unseen.delete(event.actor.id);
              return unseen.size === 0;
            }),
            true,
          ),
        () =>
          Effect.sync(() => {
            for (const agent of agents) agent.lastSeenAt = null;
            return false;
          }),
      );
    });
    const [callsRead, agentsRead] = yield* Effect.all([calls, agents.length ? seen : Effect.succeed(true)], {
      concurrency: "unbounded",
    });
    return callsRead && agentsRead ? ("available" as const) : ("unavailable" as const);
  });
}

function agentAdmissions(
  context: RouteContext,
  agents: readonly OperatorAgent[],
): Effect.Effect<ReadonlyMap<string, string>> {
  const { storage, discovery } = context.opts.config;
  const admitted = new Map<string, string>();
  if (!agents.length) return Effect.succeed(admitted);
  return bounded(
    context,
    () =>
      readAgentAdmissions(
        storage,
        agents.map((agent) => agent.name),
        resolveDiscoveryConcurrency(discovery.concurrency),
        (name, at) => admitted.set(name, at),
      ),
    () => Effect.void,
  ).pipe(Effect.as(admitted));
}

function humanLabels(
  context: RouteContext,
  authz: Authorized,
  people: readonly IdentityReference[],
): Effect.Effect<(person: IdentityReference) => string | null> {
  const auth = authz.identity.interactive ? context.opts.config.auth : [];
  const actors = people.flatMap((person) => principalActor(person, auth) ?? []);
  return Effect.map(resolveActorLabels(actors, auth), (labels) => (person: IdentityReference) => {
    const actor = principalActor(person, auth);
    return (actor && labels.get(actorKey(actor))) ?? null;
  });
}

type SharedRunsAs = Extract<OperatorRunsAs, { kind: "shared" }>;
const MISSING: SharedRunsAs = { kind: "shared", source: "missing", savedAt: null };

function sharedSource(
  context: RouteContext,
  connector: Connector,
  row: OperatorConnectorOverlay | undefined,
): Effect.Effect<SharedRunsAs> {
  const { opts } = context;
  if (connector.credential) {
    const vault = opts.config.vault;
    if (!vault) return Effect.succeed(MISSING);
    return bounded(
      context,
      () =>
        attempt(() => vault.metadata(connector.id)).pipe(
          Effect.map((metadata): SharedRunsAs => {
            if (!metadata) return MISSING;
            const bound = Object.values(metadata.fields ?? {}).some((field) => field.binding);
            return { kind: "shared", source: bound ? "secret" : "vault", savedAt: metadata.updatedAt };
          }),
        ),
      () => Effect.succeed(MISSING),
    );
  }
  const described = opts.configDescription.connectors.find((c) => c.id === connector.id);
  if (connector.startAuth || described?.auth?.mode === "oauth") {
    if (cachedMode(context)) {
      const observe = storedAuthObservation(connector);
      return observe
        ? bounded(
            context,
            () =>
              attempt(() => observe(opts.registry.contextFor(connector.id, context.baseUrl, {}))).pipe(
                Effect.map((ok): SharedRunsAs => (ok ? { kind: "shared", source: "oauth", savedAt: null } : MISSING)),
              ),
            () => Effect.succeed(MISSING),
          )
        : Effect.succeed(MISSING);
    }
    return Effect.succeed(
      row?.status === "auth_required" ? MISSING : { kind: "shared", source: "oauth", savedAt: null },
    );
  }
  if (described?.auth?.mode === "none" && described.source.kind === "remote-mcp") {
    return Effect.succeed({ kind: "shared", source: "unauthenticated", savedAt: null });
  }
  return Effect.succeed({ kind: "shared", source: "config", savedAt: null });
}

function connectedPeople(
  context: RouteContext,
  connector: Connector,
  people: readonly IdentityReference[],
): Effect.Effect<ReadonlySet<string>> {
  const { opts, baseUrl, defer } = context;
  const connected = new Set<string>();
  return Effect.forEach(
    people,
    (person) =>
      Effect.gen(function* () {
        const principalKey = yield* Effect.promise(() => identityStorageKey(person));
        const credential = connector.credential;
        let ok: boolean;
        if (credential) {
          const vault = opts.config.vault;
          ok = vault
            ? yield* bounded(
                context,
                () =>
                  attempt(() => vault.metadata(connector.id, principalKey)).pipe(
                    Effect.map(
                      (metadata) => storedCredentialShape(credential, metadata?.fields ?? null).state === "valid",
                    ),
                  ),
                () => Effect.succeed(false),
              )
            : false;
        } else if (cachedMode(context)) {
          const registry = opts.registry.scoped({ connectorIds: [connector.id], principalKey, viewer: "management" });
          const observe = storedAuthObservation(connector);
          ok = observe
            ? yield* bounded(
                context,
                () => attempt(() => observe(registry.contextFor(connector.id, baseUrl, {}))),
                () => Effect.succeed(false),
              )
            : false;
        } else {
          const registry = opts.registry.scoped({ connectorIds: [connector.id], principalKey, viewer: "management" });
          const scope = {};
          ok = yield* probe(
            context,
            registry,
            connector,
            scope,
            (signal) =>
              Effect.map(
                attempt(() =>
                  registry.statusFor(connector.id, baseUrl, scope, { signal, ...(defer ? { defer } : {}) }),
                ),
                (status) => status.state === "ok",
              ),
            () => false,
          );
        }
        if (ok) connected.add(referenceKey(person));
      }),
    { concurrency: resolveDiscoveryConcurrency(opts.config.discovery.concurrency), discard: true },
  ).pipe(Effect.as(connected));
}

function matrixFor(
  context: RouteContext,
  visible: readonly Connector[],
  rows: readonly OperatorConnectorOverlay[],
  ownersVisible: boolean,
): Effect.Effect<OperatorConnectorPoolCell[]> {
  const { opts } = context;
  const pools = [...opts.pools];
  return Effect.forEach(
    visible,
    (connector) =>
      Effect.gen(function* () {
        const columns: Array<{ pool: string | null; resolved?: ResolvedPool }> = [
          { pool: null },
          ...pools
            .filter(([, pool]) => servesConnector(pool, connector.id))
            .map(([pool, resolved]) => ({ pool, resolved })),
        ];
        const humans = (resolved: ResolvedPool | undefined) =>
          (resolved ? humansOf(resolved) : [...opts.maintainers]).filter((principal) =>
            opts.registry.connectorAdmits(connector.id, { actor: { kind: "person" }, principal, interactive: true }),
          );
        const workspace = workspaceSubjectOf(connector);
        let runsAs: (resolved: ResolvedPool | undefined, humansHere: IdentityReference[]) => OperatorRunsAs;
        if (workspace?.kind === "fixed") {
          runsAs = () => ({ kind: "workspaceFixed", subject: workspace.subject });
        } else if (workspace) {
          runsAs = (resolved) => ({
            kind: "workspace",
            humans: "self",
            agents: resolved && ownersVisible ? (resolved.owner ?? null) : null,
          });
        } else if (connector.authScope === "personal") {
          const everyone = new Map<string, IdentityReference>();
          for (const column of columns)
            for (const person of humans(column.resolved)) everyone.set(referenceKey(person), person);
          const connected = yield* connectedPeople(context, connector, [...everyone.values()]);
          runsAs = (_, humansHere) => ({
            kind: "personal",
            connectedMembers: humansHere.filter((person) => connected.has(referenceKey(person))).length,
            members: humansHere.length,
          });
        } else {
          const shared = yield* sharedSource(
            context,
            connector,
            rows.find((row) => row.id === connector.id),
          );
          runsAs = () => shared;
        }
        return columns.map(({ pool, resolved }): OperatorConnectorPoolCell => {
          const tools = resolved?.access.toolAccess?.get(connector.id);
          return {
            connectorId: connector.id,
            pool,
            tools: tools ? [...tools].filter(validName) : "all",
            runsAs: runsAs(resolved, humans(resolved)),
          };
        });
      }),
    { concurrency: resolveDiscoveryConcurrency(opts.config.discovery.concurrency) },
  ).pipe(Effect.map((cells) => cells.flat()));
}

function maintainerRead(context: RouteContext, authz: Authorized): Effect.Effect<Response, Answer> {
  const { opts } = context;
  return Effect.gen(function* () {
    const registry = opts.registry.scoped(
      scopeFor(authz, opts.config.auth.length > 0, "all", undefined, operatorViewer(opts, authz)),
    );
    const selected = context.url.searchParams.get("connector");
    const visible = registry.listConnectors().filter((connector) => selected === null || connector.id === selected);
    if (selected !== null && visible.length === 0) return yield* refuse("unknown connector", 404);
    const ids = visible.map((c) => c.id);
    const allIds = registry.listConnectors().map((c) => c.id);
    const config = structuredClone(opts.configDescription);
    config.connectors = config.connectors
      .filter((c) => ids.includes(c.id))
      .map(({ grantOwner, ...c }) => ({
        ...c,
        ...(grantOwner !== undefined && allIds.includes(grantOwner) ? { grantOwner } : {}),
        ...(c.tools ? { tools: c.tools.filter((tool) => validName(tool.name)) } : {}),
      }));
    config.classification = Object.fromEntries(
      Object.entries(config.classification)
        .filter(([id]) => ids.includes(id))
        .map(([id, tools]) => [id, Object.fromEntries(Object.entries(tools).filter(([name]) => validName(name)))]),
    );
    const ownersVisible = opts.config.auth.length > 0 && isMaintainer(opts.maintainers, authz.identity);
    config.pools = config.pools.map((pool) => ({
      ...pool,
      owner: ownersVisible ? pool.owner : null,
      tools: grants(opts.pools.get(pool.name)?.access ?? { connectorIds: [] }, ids).flatMap((grant) =>
        grant.tools === "all" ? [grant.connectorId] : grant.tools.map((tool) => `${grant.connectorId}.${tool.name}`),
      ),
      writes: pool.writes.filter((address) => allIds.includes(address.split(".")[0]!)),
      readOnlyConnectors: pool.readOnlyConnectors.filter((id) => allIds.includes(id)),
      unlisted: pool.unlisted.filter((id) => allIds.includes(id)),
    }));
    const people = new Map<string, IdentityReference>();
    for (const person of [...opts.maintainers, ...[...opts.pools.values()].flatMap(humansOf)])
      people.set(referenceKey(person), person);
    const requestActivity = routeActivityContext(context, authz);
    const cached = cachedMode(context);
    const [rows, label, slots] = yield* Effect.all(
      [
        cached
          ? Effect.succeed<OperatorConnectorOverlay[]>([])
          : Effect.forEach(visible, (c) => observe(context, registry, c, requestActivity), {
              concurrency: resolveDiscoveryConcurrency(opts.config.discovery.concurrency),
            }),
        bounded(
          context,
          () => humanLabels(context, authz, [...people.values()]),
          () => Effect.succeed(() => null),
        ),
        opts.config.accessTokens
          ? bounded(
              context,
              () => attempt(() => opts.config.accessTokens!.slots()),
              (error) => {
                logFailure(opts.config.logger, "operator agent slots read failed", failureRecord({}, error));
                return refuse("agent token slots could not be read", 503);
              },
            )
          : Effect.succeed([]),
      ],
      { concurrency: "unbounded" },
    );
    const human = (person: IdentityReference): OperatorMember => ({
      kind: "human",
      namespace: person.namespace,
      id: person.id,
      label: label(person),
    });
    const pools: OperatorPoolV2[] = [...opts.pools].map(([name, pool]) => ({
      name,
      humanPath: pool.members[0]?.kind === "human" ? "/mcp" : null,
      agentPath: pool.members[0]?.kind === "agent" ? `/agent/${name}` : null,
      readOnly: pool.readOnly,
      surface: pool.native ? "native" : "meta",
      executeCode: pool.native?.executeCode !== false,
      owner: ownersVisible ? (pool.owner ?? null) : null,
      tools: grants(pool.access, allIds),
      writes: writeAddresses(pool.access, allIds),
      readOnlyConnectors: readOnlyConnectorIds(pool.access, allIds),
      unlisted: [...(pool.unlisted ?? [])].filter((id) => allIds.includes(id)),
      members: pool.members.map((member) =>
        member.kind === "agent" ? { kind: "agent", name: member.name } : human(member),
      ),
    }));
    const tokenSlots = new Map(slots.map(({ name, ...token }) => [name, token]));
    if (opts.config.accessTokens && opts.config.agents.some((name) => !tokenSlots.has(name))) {
      return yield* refuse("agent token slots could not be read", 503);
    }
    const agents: OperatorAgent[] = agentDescriptions(opts.config).map(({ name, credentialTypes }) => ({
      name,
      credentialTypes: [...credentialTypes],
      pools: [...opts.pools]
        .filter(([, pool]) => pool.members.some((member) => member.kind === "agent" && member.name === name))
        .map(([pool]) => pool),
      token: tokenSlots.get(name) ?? null,
      lastSeenAt: null,
    }));
    const admissions = yield* Effect.cached(agentAdmissions(context, agents));
    const activity = yield* scanOperatorActivity(context, authz, registry, rows, agents, admissions);
    let admissionsVisible = readsActivity(opts, authz) && activity !== "forbidden";
    if (admissionsVisible && activity === "unconfigured" && opts.config.activity?.readGate) {
      admissionsVisible = yield* bounded(
        context,
        () => attempt(async () => (await opts.config.activity!.readGate!(authz.actor)) === true),
        () => Effect.succeed(false),
      );
    }
    if (admissionsVisible) {
      const admitted = yield* admissions;
      for (const agent of agents) {
        const at = admitted.get(agent.name);
        if (at && (!agent.lastSeenAt || at > agent.lastSeenAt)) agent.lastSeenAt = at;
      }
    }
    const matrix = yield* matrixFor(context, visible, rows, ownersVisible);
    const sources = opts.configValueSources?.();
    const contract: OperatorUiContractV2 = {
      schemaVersion: 2,
      role: "maintainer",
      config,
      configSources: Object.fromEntries(configValuePaths(config).map((path) => [path, sources?.[path] ?? "config"])),
      live: { connectors: rows, activity },
      root: { path: "/mcp", readOnly: opts.config.readOnly, maintainers: opts.maintainers.map(human) },
      pools,
      agents,
      matrix,
      connectors: [],
      you: { interactive: authz.identity.interactive, viewerKey: yield* operatorViewerKey(context, authz) },
    };
    return privateJson(contract);
  });
}

function memberManage(
  context: RouteContext,
  authz: Authorized,
  connector: Connector,
): Effect.Effect<OperatorMemberManage> {
  const { opts } = context;
  const principalKey = authz.principalKey;
  if (!principalKey || !mayManageConnector(opts, authz, connector)) return Effect.succeed({ kind: "none" });
  const owner = connector.authScope === "personal" ? principalKey : undefined;
  const credential = connector.credential;
  if (credential) {
    const vault = opts.config.vault;
    if (!vault) return Effect.succeed({ kind: "none" });
    const card = {
      kind: "credential" as const,
      label: credential.label,
      ...(credential.description ? { description: credential.description } : {}),
      ...(credential.fields?.length
        ? {
            fields: credential.fields.map((field) => ({
              name: field.name,
              label: field.label,
              ...(field.description ? { description: field.description } : {}),
            })),
          }
        : {}),
      ...(credentialTestRule(connector).mode !== null ? { testable: true as const } : {}),
    };
    return bounded(
      context,
      () =>
        attempt(() => vault.metadata(connector.id, owner)).pipe(
          Effect.map((metadata): OperatorMemberManage => {
            if (!metadata) return { ...card, actions: ["save"] };
            const shape = storedCredentialShape(credential, metadata.fields ?? null);
            return {
              ...card,
              actions: card.testable && shape.state === "valid" ? ["save", "test", "clear"] : ["save", "clear"],
            };
          }),
        ),
      () => Effect.succeed<OperatorMemberManage>({ ...card, actions: ["save"] }),
    );
  }
  const actions = oauthActions(context, connector);
  if (actions.length === 0) return Effect.succeed({ kind: "none" });
  return Effect.succeed({
    kind: "oauth",
    ...(accountRestrictionOf(connector) ? { reconnectKeepsGrant: true as const } : {}),
    actions,
  });
}

function oauthActions({ opts }: RouteContext, connector: Connector): Array<"connect" | "restart" | "disconnect"> {
  const connects = connector.startAuth && connector.finishAuth && connector.verifyState;
  return [
    ...(connects && !oauthConnectUnavailable(opts) ? (["connect", "restart"] as const) : []),
    ...(connector.disconnectAuth ? (["disconnect"] as const) : []),
  ];
}

function memberConnector(
  context: RouteContext,
  authz: Authorized,
  registry: RegistryView,
  connector: Connector,
  pools: ReadonlyArray<[string, ResolvedPool]>,
  activity: ActivityRequestContext | undefined,
  managesShared = false,
): Effect.Effect<OperatorMemberConnector> {
  const { baseUrl, defer } = context;
  const id = connector.id;
  const personal = connector.authScope === "personal";
  const managed = personal || managesShared;
  const serving = pools.filter(([, pool]) => servesConnector(pool, id));
  const granted =
    pools.length === 0 || serving.some(([, pool]) => !pool.access.toolAccess?.has(id))
      ? "all"
      : new Set(serving.flatMap(([, pool]) => [...pool.access.toolAccess!.get(id)!]));
  const scope = requestScope(activity);
  type Seen = { connection: OperatorMemberConnector["connection"]; tools: ToolDef[] };
  return Effect.gen(function* () {
    const seen = yield* probe<Seen>(
      context,
      registry,
      connector,
      scope,
      (signal) =>
        managed
          ? Effect.map(
              observed(context, registry, connector, scope, signal),
              ({ status, drift, tools, catalogFailed }) => {
                const problem = uiProblemFor(connector, status.state, { credentialDrift: drift, catalogFailed });
                return {
                  connection: {
                    state: status.state,
                    ...(problem ? { problem } : {}),
                    ...(status.state === "ok" && status.account !== undefined ? { account: status.account } : {}),
                  },
                  tools,
                };
              },
            )
          : attempt(() => registry.getTools(id, baseUrl, scope, { signal, ...(defer ? { defer } : {}) })).pipe(
              Effect.orElseSucceed((): ToolDef[] => []),
              Effect.map((tools) => ({ connection: null, tools })),
            ),
      () => ({ connection: managed ? { state: "error", problem: "connector_unavailable" } : null, tools: [] }),
    );
    const owner = context.opts.registry.grantOwner(id);
    const ownerShown = owner !== id && context.opts.registry.connectorAdmits(owner, authz.identity);
    const manage = managed && owner === id ? yield* memberManage(context, authz, connector) : { kind: "none" as const };
    const addresses = new Set<string>();
    const tools = describedTools(seen.tools).flatMap((tool) => {
      if (!validName(tool.name) || (granted !== "all" && !granted.has(tool.name))) return [];
      const address = `${id}.${tool.name}`;
      if (addresses.has(address)) return [];
      addresses.add(address);
      return [{ address, classification: classified(tool) }];
    });
    return {
      id,
      title: connector.title ?? id,
      pools: serving.map(([name]) => name),
      authScope: personal ? ("personal" as const) : ("shared" as const),
      tools,
      connection: seen.connection,
      manage,
      ...(ownerShown ? { grantOwner: owner } : {}),
    };
  });
}

function memberPools(context: RouteContext, authz: Authorized): Array<[string, ResolvedPool]> {
  const match = personPool(context.opts, authz.identity);
  return match ? [[match.name, match.pool]] : [];
}

function memberRead(
  context: RouteContext,
  authz: Authorized,
  pools: Array<[string, ResolvedPool]>,
): Effect.Effect<Response, Answer> {
  const { opts } = context;
  return Effect.gen(function* () {
    const allIds = opts.registry
      .listConnectors()
      .map((c) => c.id)
      .filter((id) => opts.registry.connectorAdmits(id, authz.identity));
    const ids = new Set(allIds.filter((id) => pools.some(([, pool]) => servesConnector(pool, id))));
    for (const id of ids) {
      const owner = opts.registry.grantOwner(id);
      if (owner !== id && opts.registry.getConnector(owner)?.authScope === "personal" && allIds.includes(owner))
        ids.add(owner);
    }
    const registry = opts.registry.scoped(scopeFor(authz, opts.config.auth.length > 0, [...ids], pools[0]![0]));
    const selected = context.url.searchParams.get("connector");
    const visible = registry
      .listConnectors()
      .filter((connector) => ids.has(connector.id) && (selected === null || connector.id === selected));
    if (selected !== null && visible.length === 0) return yield* refuse("unknown connector", 404);
    const activity = routeActivityContext(context, authz);
    const connectors = yield* Effect.forEach(
      visible,
      (connector) => memberConnector(context, authz, registry, connector, pools, activity),
      { concurrency: resolveDiscoveryConcurrency(opts.config.discovery.concurrency) },
    );
    const contract: OperatorUiContractV2 = {
      schemaVersion: 2,
      role: "member",
      config: null,
      configSources: null,
      live: { connectors: [], activity: "forbidden" },
      root: null,
      pools: pools.map(([name, pool]) => ({
        name,
        humanPath: "/mcp",
        agentPath: null,
        readOnly: pool.readOnly,
        surface: pool.native ? "native" : "meta",
        executeCode: pool.native?.executeCode !== false,
        owner: null,
        tools: grants(pool.access, allIds),
        writes: writeAddresses(pool.access, allIds),
        readOnlyConnectors: readOnlyConnectorIds(pool.access, allIds),
        unlisted: [],
        members: [],
      })),
      agents: [],
      matrix: [],
      connectors,
      you: { interactive: authz.identity.interactive, viewerKey: yield* operatorViewerKey(context, authz) },
    };
    return privateJson(contract);
  });
}

function configRead(context: RouteContext): Effect.Effect<Response, Answer> {
  return Effect.gen(function* () {
    const authz = yield* authorized(context);
    if (admitsMaintainer(context.opts, authz)) {
      if (!cachedMode(context)) return yield* maintainerRead(context, authz);
      cachedMaintainers.add(context);
      return yield* withDeadlineEffect(() => maintainerRead(context, authz), {
        timeoutMs: 5000,
        signal: context.request.signal,
        timeoutError: new Error("Operator metadata timed out."),
      }).pipe(Effect.catch(() => refuse("operator metadata could not be read", 503)));
    }
    const pools = memberPools(context, authz);
    if (pools.length > 0) return yield* memberRead(context, authz, pools);
    return yield* refuse("not found", 404);
  });
}

const SUBJECT_LOOKUP_TIMEOUT_MS = 5_000;

function mappedAccount(
  context: RouteContext,
  authz: Authorized,
  subject: SubjectMapping,
  connectors: readonly Connector[],
): Effect.Effect<OperatorDelegatedConnector[]> {
  const { opts, request } = context;
  return withDeadlineEffect(
    (signal) =>
      Effect.tryPromise({
        try: async () => mappedAddress(await subject(authz.identity, { signal })),
        catch: () => new Error("The subject mapping failed."),
      }),
    {
      timeoutMs: Math.min(SUBJECT_LOOKUP_TIMEOUT_MS, opts.config.discovery.probeTimeoutMs),
      signal: request.signal,
      timeoutError: new Error("The subject mapping timed out."),
    },
  ).pipe(
    Effect.map((account) =>
      account === undefined ? [] : connectors.map(({ id, title }) => ({ id, title: title ?? id, account })),
    ),
    Effect.catch(() =>
      Effect.sync(() => {
        for (const { id } of connectors) {
          logFailure(opts.config.logger, "workspace account lookup failed", failureRecord({ connector: id }));
        }
        return [];
      }),
    ),
  );
}

function delegatedConnectors(
  context: RouteContext,
  authz: Authorized,
  reachable: readonly Connector[],
): Effect.Effect<OperatorDelegatedConnector[]> {
  if (authz.identity.agent !== undefined) return Effect.succeed([]);
  const mappings = new Map<SubjectMapping, Connector[]>();
  for (const connector of reachable) {
    const workspace = workspaceSubjectOf(connector);
    if (workspace?.kind !== "mapping" || !context.opts.registry.connectorAdmits(connector.id, authz.identity)) continue;
    mappings.set(workspace.subject, [...(mappings.get(workspace.subject) ?? []), connector]);
  }
  return Effect.forEach(mappings, ([subject, connectors]) => mappedAccount(context, authz, subject, connectors), {
    concurrency: "unbounded",
  }).pipe(Effect.map((accounts) => accounts.flat()));
}

function holdsSharedAuth(context: RouteContext, connector: Connector): boolean {
  if (context.opts.registry.grantOwner(connector.id) !== connector.id) return false;
  return connector.credential ? Boolean(context.opts.config.vault) : oauthActions(context, connector).length > 0;
}

function connectionsRead(context: RouteContext): Effect.Effect<Response, Answer> {
  const { opts, request } = context;
  return Effect.gen(function* () {
    const appOrigin = appRequestOrigin(request, configuredAppOrigins(opts.config.auth));
    if (request.headers.has("origin") && !isSameOrigin(request, context.baseUrl) && !appOrigin) {
      return yield* refuse("same-origin request required", 403);
    }
    const authz = yield* authorizedPerson(context, "connection management");
    const registry = yield* managementRegistry(context, authz);
    const pools = memberPools(context, authz);
    const activity = routeActivityContext(context, authz);
    const reachable = registry.listConnectors();
    const manageable = reachable.filter(
      (connector) =>
        appReaches(appOrigin, opts.config.auth, connector) &&
        mayManageConnector(opts, authz, connector) &&
        (connector.authScope === "personal" || holdsSharedAuth(context, connector)),
    );
    const [listed, delegated] = yield* Effect.all(
      [
        Effect.forEach(
          manageable,
          (connector) => memberConnector(context, authz, registry, connector, pools, activity, true),
          { concurrency: resolveDiscoveryConcurrency(opts.config.discovery.concurrency) },
        ),
        delegatedConnectors(context, authz, reachable),
      ],
      { concurrency: "unbounded" },
    );
    const connections: OperatorConnections = {
      schemaVersion: 1,
      connectors: listed.filter((connector) => connector.authScope === "personal"),
      delegated,
      shared: listed.filter((connector) => connector.authScope === "shared"),
      viewerKey: yield* operatorViewerKey(context, authz),
    };
    return privateJson(connections);
  });
}

export async function routeUiConfig(context: RouteContext): Promise<Response | null> {
  if (context.path === "/ui/api/connections") {
    if (context.request.method !== "GET") return privateJson({ error: "method not allowed" }, { status: 405 });
    return serveOperator(connectionsRead(context), context.request.signal);
  }
  if (context.path !== "/ui/api/config") return null;
  if (context.request.method !== "GET") return privateJson({ error: "method not allowed" }, { status: 405 });
  return serveOperator(configRead(context), context.request.signal);
}
