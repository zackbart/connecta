import type { AgentRouteNames } from "../types.js";
import { authorizationCredential, authorizationRequest, isMachineCredential } from "../inbound-credential.js";
import { isVercelAgentCredential } from "../auth/vercel-agent.js";
import type { ActivityActor } from "../activity.js";
import type { DeferredWork } from "../connector-scope.js";
import { htmlSecurityHeaders } from "../html-security.js";
import type { AdmissionController } from "../executor-admission.js";
import type { Registry, RegistryScope } from "../registry.js";
import type { ConnectorAccess } from "../connector-access.js";
import { isMaintainer, isMember, presentsReadOnly, type ResolvedPool } from "../membership.js";
import type {
  AuthenticatedIdentity,
  Executor,
  IdentityReference,
  InboundAuth,
  InboundAuthRuntimeContext,
} from "../types.js";
import { identityStorageKey, validIdentityReference } from "../identity.js";
import { admitForwardableCredential } from "../forwarded-credential.js";
import { assertsAgents, isAgentName } from "../agent-identity.js";
import { authenticate } from "../auth-admission.js";
import { attachFailureFacts, carryFailureFacts, failureRecord, logFailure } from "../operator-record.js";
import type { Logger } from "../types.js";
import type { ResolvedConfig } from "../config.js";
import { isExactOrigin } from "../exact-origin.js";

import { authCall, authFlow, authInvoke, authProgram, registerAuth } from "../auth/native.js";
import { runEdge } from "../runtime/run.js";
import type { AuthResult } from "../types.js";

export interface ServerOptions {
  /**
   * Everything createConnecta resolved from configuration: auth, identity,
   * URLs, modules, logger, and every limit with its default applied. Routes
   * read it here rather than from fields copied out of it one by one.
   */
  config: ResolvedConfig;
  /** Construction-time allowlisted snapshot, frozen by describeConfig. */
  configDescription: import("../describe-config.js").ConnectaConfigDescription;
  configValueSources?: () => Readonly<Record<string, "default" | "config">>;
  registry: Registry;
  /** Resolved `maintainers`: the only principals plain `/mcp` and operator routes admit. */
  maintainers: readonly IdentityReference[];
  /** Validated named pools: people's at plain `/mcp`, agents' at `/agent/<name>`; empty when none declared. */
  pools: ReadonlyMap<string, ResolvedPool>;
  /** Required sandbox backing execute_code, wrapped in fallback admission if needed. */
  executor: Executor;
  /** Sanitized identity of the configured sandbox, when it has one. */
  executorName?: string | undefined;
  /** Global FIFO boundary for all non-preflight `/mcp` requests. */
  requestAdmission: AdmissionController;
  /** Route names agent text uses outside native pools: meta, or program form for the eval code arm only. */
  routes: AgentRouteNames;
}

export interface RuntimeExecutionContext extends InboundAuthRuntimeContext {
  waitUntil(promise: Promise<unknown>): void;
  /**
   * When the Node adapter received this request's headers, before it buffered
   * the body. It comes from the host, never from anything the request carries.
   * Workers read the body lazily, so the route's own clock already counts upload.
   */
  readonly requestArrivedAt?: number;
}

export interface RouteContext {
  request: Request;
  url: URL;
  path: string;
  baseUrl: string;
  opts: ServerOptions;
  defer: DeferredWork | undefined;
  runtimeContext: RuntimeExecutionContext | undefined;
}

export function privateJson(body: unknown, init: ResponseInit = {}): Response {
  const headers = new Headers(init.headers);
  headers.set("Content-Type", "application/json");
  headers.set("Cache-Control", "no-store");
  headers.set("Referrer-Policy", "no-referrer");
  return new Response(JSON.stringify(body), { ...init, headers });
}

/**
 * The body as text, or undefined once it is longer than `maxChars`. No UTF-16
 * unit costs more than three bytes, and a malformed sequence decodes to one
 * U+FFFD per at most three bytes, so a body past three bytes per character is
 * past the limit too — and reading stops there, instead of buffering whatever
 * a client cares to send before measuring it.
 */
export async function boundedText(request: Request, maxChars: number): Promise<string | undefined> {
  if (!request.body) return "";
  const maxBytes = maxChars * 3;
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      reader.cancel().catch(() => {});
      return undefined;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const text = new TextDecoder().decode(bytes);
  return text.length > maxChars ? undefined : text;
}

const MAX_LOGGED_VALUE_LENGTH = 64;

/**
 * Bounded, escaped form of a caller-influenced value (an identity id or OAuth
 * callback connector id) for the operator log. Goes
 * through JSON.stringify so a caller-controlled newline or control character
 * cannot forge a log line, plus a hand-rolled escape for U+2028/U+2029, which
 * JSON.stringify leaves raw even though a log reader treats them as line
 * terminators. Truncated to a small shared cap so an oversized value cannot
 * flood the log either.
 */
export function loggableValue(requested: string): string {
  const bounded = requested.slice(0, MAX_LOGGED_VALUE_LENGTH);
  const escaped = JSON.stringify(bounded).replace(/[\u2028\u2029]/g, (ch) => `\\u${ch.charCodeAt(0).toString(16)}`);
  return escaped + (bounded.length < requested.length ? " (truncated)" : "");
}

const ACTIVITY_ACTOR_NAMESPACE_RE = /^[\x21-\x7e]{1,256}$/;

export function activityActorNamespace(provider: InboundAuth): string | undefined {
  return typeof provider.activityActorNamespace === "string" &&
    ACTIVITY_ACTOR_NAMESPACE_RE.test(provider.activityActorNamespace)
    ? provider.activityActorNamespace
    : undefined;
}

/** Metadata routing and challenge selection use the same first actual answer. */
export async function authMetadata(
  request: Request,
  baseUrl: string,
  auth: readonly InboundAuth[],
): Promise<{ provider: InboundAuth; response: Response } | null> {
  for (const provider of auth) {
    const response = await provider.handleMetadata?.(request, baseUrl);
    if (response) return { provider, response };
  }
  return null;
}

function providerChallenge(
  response: Response,
  request: Request,
  baseUrl: string,
  auth: readonly InboundAuth[],
  refusingProvider?: InboundAuth,
): Promise<Response> {
  return runEdge(authProgram<Response>(providerChallengeNative, [response, request, baseUrl, auth, refusingProvider]));
}
const providerChallengeNative = /* @__PURE__ */ registerAuth(
  providerChallenge,
  function (
    response: Response,
    request: Request,
    baseUrl: string,
    auth: readonly InboundAuth[],
    refusingProvider?: InboundAuth,
  ) {
    return authFlow<Response>(function* () {
      const privateHeaders = new Headers(response.headers);
      privateHeaders.set("Cache-Control", "no-store");
      response = carryFailureFacts(
        response,
        new Response(response.body, {
          status: response.status,
          statusText: response.statusText,
          headers: privateHeaders,
        }),
      );
      if (response.status !== 401) return response;
      if (!response.headers.has("WWW-Authenticate")) {
        const headers = new Headers(response.headers);
        headers.set("WWW-Authenticate", refusingProvider?.challenge?.(request, baseUrl) ?? "Bearer");
        response = carryFailureFacts(
          response,
          new Response(response.body, { status: response.status, statusText: response.statusText, headers }),
        );
      }
      const metadataRequest = new Request(new URL("/.well-known/oauth-protected-resource", baseUrl), {
        signal: request.signal,
      });
      const owner = (yield authCall(authMetadata, [metadataRequest, baseUrl, auth])) as {
        provider: InboundAuth;
        response: Response;
      } | null;
      if (!owner) return response;
      if (owner.response.body) yield authInvoke(owner.response.body, "cancel", []);
      const challenge = owner.provider.challenge?.(request, baseUrl);
      if (!challenge) return response;
      const headers = new Headers(response.headers);
      headers.set("WWW-Authenticate", challenge);
      return carryFailureFacts(
        response,
        new Response(response.body, { status: response.status, statusText: response.statusText, headers }),
      );
    });
  },
);

function recognizedProvider(
  request: Request,
  auth: readonly InboundAuth[],
  runtimeContext?: RuntimeExecutionContext,
): InboundAuth | undefined {
  for (const provider of auth) {
    if (!provider.recognizesCredential) continue;
    const recognized = provider.recognizesCredential(request, runtimeContext);
    if (typeof recognized !== "boolean") {
      void Promise.resolve(recognized).catch(() => {});
      throw new Error("invalid credential recognition verdict");
    }
    if (recognized) return provider;
  }
  return undefined;
}

export function authorize(
  request: Request,
  baseUrl: string,
  auth: readonly InboundAuth[],
  runtimeContext?: RuntimeExecutionContext,
  partitionIdentity = true,
  interactiveOnly = false,
  logger: Logger = console,
): Promise<
  | {
      ok: true;
      actor: ActivityActor;
      identity: AuthenticatedIdentity;
      sessionCookies?: readonly string[];
      subjectKey?: string;
      principalKey?: string;
    }
  | {
      ok: false;
      response: Response;
    }
> {
  return runEdge(
    authProgram<
      | {
          ok: true;
          actor: ActivityActor;
          identity: AuthenticatedIdentity;
          sessionCookies?: readonly string[];
          subjectKey?: string;
          principalKey?: string;
        }
      | {
          ok: false;
          response: Response;
        }
    >(authorizeNative, [request, baseUrl, auth, runtimeContext, partitionIdentity, interactiveOnly, logger]),
  );
}
const authorizeNative = /* @__PURE__ */ registerAuth(
  authorize,
  function (
    request: Request,
    baseUrl: string,
    auth: readonly InboundAuth[],
    runtimeContext?: RuntimeExecutionContext,
    partitionIdentity: boolean = true,
    interactiveOnly: boolean = false,
    logger: Logger = console,
  ) {
    return authFlow<
      | {
          ok: true;
          actor: ActivityActor;
          identity: AuthenticatedIdentity;
          sessionCookies?: readonly string[];
          subjectKey?: string;
          principalKey?: string;
        }
      | {
          ok: false;
          response: Response;
        }
    >(function* () {
      const credential = authorizationCredential(request);
      const explicit = credential.kind !== "absent";
      if (credential.kind === "invalid") {
        const challenge =
          auth.find((provider: InboundAuth) => !assertsAgents(provider))?.challenge?.(request, baseUrl) ?? "Bearer";
        return {
          ok: false,
          response: (yield authCall(providerChallenge, [
            privateJson(
              { error: "unauthorized" },
              {
                status: 401,
                headers: { "WWW-Authenticate": challenge },
              },
            ),
            request,
            baseUrl,
            auth,
          ])) as Response,
        };
      }
      request = authorizationRequest(request);
      if (explicit && runtimeContext) runtimeContext = { waitUntil: runtimeContext.waitUntil.bind(runtimeContext) };
      const machineCredential = isMachineCredential(request) || isVercelAgentCredential(request);
      if (interactiveOnly && machineCredential) {
        return { ok: false, response: privateJson({ error: "authenticated user required" }, { status: 403 }) };
      }
      if (machineCredential) {
        return {
          ok: false,
          response: (yield authCall(providerChallenge, [
            privateJson(
              { error: "unauthorized" },
              {
                status: 401,
                headers: { "WWW-Authenticate": "Bearer" },
              },
            ),
            request,
            baseUrl,
            auth,
          ])) as Response,
        };
      }
      if (auth.length === 0 && !interactiveOnly && !explicit) {
        const actor = { kind: "anonymous" } as const;
        const identity: AuthenticatedIdentity = { actor, interactive: false };
        return { ok: true, actor, identity };
      }
      const humanAuth = auth.filter((provider: InboundAuth) => !assertsAgents(provider));
      let recognized: InboundAuth | undefined;
      try {
        recognized = recognizedProvider(request, humanAuth, runtimeContext);
      } catch {
        return { ok: false, response: privateJson({ error: "credential recognition failed" }, { status: 403 }) };
      }
      if (interactiveOnly && recognized && !recognized.interactiveOperator) {
        return { ok: false, response: privateJson({ error: "authenticated user required" }, { status: 403 }) };
      }
      let lastResponse: Response | null = null;
      const eligible = humanAuth.filter(
        (provider: InboundAuth) =>
          (!interactiveOnly || provider.interactiveOperator) &&
          (!explicit || provider.kind !== "access_token" || !provider.recognizesCredential),
      );
      const candidates = recognized ? [recognized] : explicit ? eligible.slice(0, 1) : eligible;
      for (const provider of candidates) {
        const admission = (yield authCall(authenticate, [
          provider,
          request,
          baseUrl,
          runtimeContext,
          logger,
          runtimeContext?.waitUntil.bind(runtimeContext),
        ])) as
          | {
              admitted: true;
              result: AuthResult;
            }
          | {
              admitted: false;
              response: Response;
            };
        if (!admission.admitted) return { ok: false, response: admission.response };
        const result = admission.result;
        if (!result.ok && result.response.status === 503 && provider.kind === "cloudflare-access") {
          logFailure(
            logger,
            "Cloudflare Access verification unavailable",
            failureRecord(
              {
                accessContext: Boolean(runtimeContext?.access),
                authorizationHeader: credential.kind,
              },
              result.response,
            ),
          );
        }
        const agent = result.ok ? result.agent : undefined;
        if (result.ok && agent !== undefined) {
          lastResponse = privateJson(
            { error: "unauthorized" },
            {
              status: 401,
              headers: { "WWW-Authenticate": "Bearer" },
            },
          );
          break;
        }
        if (result.ok) {
          if (interactiveOnly && !result.userId) {
            return { ok: false, response: privateJson({ error: "authenticated user required" }, { status: 403 }) };
          }
          const subjectId = result.subjectId ?? result.userId;
          const actorNamespace = activityActorNamespace(provider);
          const derivedPrincipal =
            result.userId && actorNamespace ? { namespace: actorNamespace, id: result.userId } : undefined;
          const principal = validIdentityReference(result.principal) ? result.principal : derivedPrincipal;
          const subject = subjectId
            ? { namespace: actorNamespace ?? `connecta:auth:${provider.kind}`, id: subjectId }
            : principal;
          const interactive = Boolean(result.userId && provider.interactiveOperator);
          const actorId = agent ?? subjectId ?? principal?.id;
          const recordNamespace = actorNamespace ?? (subjectId === undefined ? principal?.namespace : undefined);
          const actor: ActivityActor = {
            kind: provider.kind,
            ...(actorId ? { id: actorId } : {}),
            ...(actorId && recordNamespace ? { namespace: recordNamespace } : {}),
          };
          const identity: AuthenticatedIdentity = {
            actor,
            ...(subject ? { subject } : {}),
            ...(principal ? { principal } : {}),
            ...(agent !== undefined ? { agent } : {}),
            interactive,
          };
          admitForwardableCredential(identity, result, runtimeContext?.waitUntil.bind(runtimeContext));
          return {
            ok: true,
            actor,
            identity,
            ...(result.sessionCookies?.length ? { sessionCookies: result.sessionCookies } : {}),
            ...(subject && partitionIdentity
              ? { subjectKey: (yield authCall(identityStorageKey, [subject])) as string }
              : {}),
            ...(principal && partitionIdentity
              ? { principalKey: (yield authCall(identityStorageKey, [principal])) as string }
              : {}),
          };
        }
        lastResponse = result.response;
        if (recognized || result.response.status !== 401) break;
      }
      return {
        ok: false,
        response: (yield authCall(providerChallenge, [
          lastResponse ??
            attachFailureFacts(
              privateJson(
                { error: "unauthorized" },
                {
                  status: 401,
                  headers: { "WWW-Authenticate": "Bearer" },
                },
              ),
              { reason: "authentication_provider_missing" },
            ),
          request,
          baseUrl,
          auth,
          explicit ? candidates[0] : undefined,
        ])) as Response,
      };
    });
  },
);

function agentChallenge(): { ok: false; response: Response } {
  return {
    ok: false,
    response: privateJson({ error: "unauthorized" }, { status: 401, headers: { "WWW-Authenticate": "Bearer" } }),
  };
}

/**
 * Admission at an agent endpoint, `/agent/<pool>`. Only the built-in
 * agent credential adapters are consulted: Clerk and Access never run, cookies and Clerk
 * handshake parameters are stripped, and the runtime context, which carries
 * Access's `ctx.access` even on a bypassed path, is never passed. Anything but
 * an admitted declared agent gets the machine-only challenge.
 */
export function authorizeAgent(
  request: Request,
  baseUrl: string,
  auth: readonly InboundAuth[],
  logger: Logger = console,
  settle?: (pending: Promise<unknown>) => void,
): Promise<Awaited<ReturnType<typeof authorize>>> {
  return runEdge(
    authProgram<
      | {
          ok: true;
          actor: ActivityActor;
          identity: AuthenticatedIdentity;
          sessionCookies?: readonly string[];
          subjectKey?: string;
          principalKey?: string;
        }
      | {
          ok: false;
          response: Response;
        }
    >(authorizeAgentNative, [request, baseUrl, auth, logger, settle]),
  );
}
const authorizeAgentNative = /* @__PURE__ */ registerAuth(
  authorizeAgent,
  function (
    request: Request,
    baseUrl: string,
    auth: readonly InboundAuth[],
    logger: Logger = console,
    settle?: (pending: Promise<unknown>) => void,
  ) {
    return authFlow<
      | {
          ok: true;
          actor: ActivityActor;
          identity: AuthenticatedIdentity;
          sessionCookies?: readonly string[];
          subjectKey?: string;
          principalKey?: string;
        }
      | {
          ok: false;
          response: Response;
        }
    >(function* () {
      const provider = auth.find(
        (candidate: InboundAuth) => assertsAgents(candidate) && candidate.recognizesCredential?.(request) === true,
      );
      if (!provider) return agentChallenge();
      let result: Awaited<ReturnType<InboundAuth["authorize"]>>;
      try {
        const admission = (yield authCall(authenticate, [
          provider,
          authorizationRequest(request),
          baseUrl,
          undefined,
          logger,
          settle,
        ])) as
          | {
              admitted: true;
              result: AuthResult;
            }
          | {
              admitted: false;
              response: Response;
            };
        if (!admission.admitted) return { ok: false, response: admission.response };
        result = admission.result;
      } catch {
        return agentChallenge();
      }
      if (!result.ok) {
        if (result.response.status === 503) return result;
        void result.response.body?.cancel().catch(() => {});
        return agentChallenge();
      }
      const { agent } = result;
      if (!isAgentName(agent) || result.userId !== undefined || result.principal !== undefined) return agentChallenge();
      const namespace = activityActorNamespace(provider);
      const subject = { namespace: namespace ?? `connecta:auth:${provider.kind}`, id: result.subjectId ?? agent };
      const actor: ActivityActor = { kind: provider.kind, id: agent, ...(namespace ? { namespace } : {}) };
      return {
        ok: true,
        actor,
        identity: { actor, subject, agent, interactive: false },
        subjectKey: (yield authCall(identityStorageKey, [subject])) as string,
      };
    });
  },
);

/** Human routes reject machine credentials before any verification or storage I/O. */
export function authorizeUiIdentity(
  request: Request,
  baseUrl: string,
  auth: readonly InboundAuth[],
  purpose: string,
  runtimeContext?: RuntimeExecutionContext,
  logger: Logger = console,
): Promise<Awaited<ReturnType<typeof authorize>>> {
  return runEdge(
    authProgram<
      | {
          ok: true;
          actor: ActivityActor;
          identity: AuthenticatedIdentity;
          sessionCookies?: readonly string[];
          subjectKey?: string;
          principalKey?: string;
        }
      | {
          ok: false;
          response: Response;
        }
    >(authorizeUiIdentityNative, [request, baseUrl, auth, purpose, runtimeContext, logger]),
  );
}
const authorizeUiIdentityNative = /* @__PURE__ */ registerAuth(
  authorizeUiIdentity,
  function (
    request: Request,
    baseUrl: string,
    auth: readonly InboundAuth[],
    purpose: string,
    runtimeContext?: RuntimeExecutionContext,
    logger: Logger = console,
  ) {
    return authFlow<
      | {
          ok: true;
          actor: ActivityActor;
          identity: AuthenticatedIdentity;
          sessionCookies?: readonly string[];
          subjectKey?: string;
          principalKey?: string;
        }
      | {
          ok: false;
          response: Response;
        }
    >(function* () {
      if (!auth.some((provider: InboundAuth) => provider.interactiveOperator)) {
        return {
          ok: false,
          response: privateJson({ error: `${purpose} requires interactive user authentication` }, { status: 403 }),
        };
      }
      return (yield authCall(authorize, [request, baseUrl, auth, runtimeContext, true, true, logger])) as
        | {
            ok: true;
            actor: ActivityActor;
            identity: AuthenticatedIdentity;
            sessionCookies?: readonly string[];
            subjectKey?: string;
            principalKey?: string;
          }
        | {
            ok: false;
            response: Response;
          };
    });
  },
);

export function isSameOrigin(request: Request, baseUrl: string): boolean {
  const origin = request.headers.get("origin");
  return isExactOrigin(origin) && origin === new URL(baseUrl).origin;
}

export function withSecurityHeaders(response: Response, requestUrl: URL): Response {
  const headers = response.headers.get("Content-Type")?.toLowerCase().startsWith("text/html")
    ? htmlSecurityHeaders(response.headers)
    : new Headers(response.headers);
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Referrer-Policy", "no-referrer");
  if (requestUrl.protocol === "https:") {
    headers.set("Strict-Transport-Security", "max-age=31536000");
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

type AuthorizedIdentity = Extract<Awaited<ReturnType<typeof authorize>>, { ok: true }>;

/**
 * Every operator route admits a maintainer. An open
 * deployment has no inbound auth and so no maintainers: its one anonymous
 * caller keeps the whole default endpoint, as the startup warning says.
 */
export function admitsMaintainer(opts: ServerOptions, authz: Pick<AuthorizedIdentity, "identity">): boolean {
  return opts.config.auth.length === 0 || isMaintainer(opts.maintainers, authz.identity);
}

/**
 * The one pool plain `/mcp` serves this person, matched only against the
 * resolved namespaced principal. An agent is never admitted here, even when listed.
 */
export function personPool(
  opts: ServerOptions,
  identity: Readonly<AuthenticatedIdentity>,
): { name: string; pool: ResolvedPool } | undefined {
  if (identity.agent !== undefined) return undefined;
  for (const [name, pool] of opts.pools) {
    if (pool.members.some((member) => isMember(member, identity))) return { name, pool };
  }
  return undefined;
}

function agentPool(
  opts: ServerOptions,
  name: string,
  identity: Readonly<AuthenticatedIdentity>,
): { name: string; pool: ResolvedPool } | undefined {
  if (identity.agent === undefined) return undefined;
  const pool = opts.pools.get(name);
  return pool?.members.some((member) => member.kind === "agent" && isMember(member, identity))
    ? { name, pool }
    : undefined;
}

export interface EndpointScope {
  readonly pool?: string;
  readonly access: ConnectorAccess;
  readonly readOnly: boolean;
  readonly poolOwner?: string;
  readonly skillSources: "all" | readonly string[];
}

/** What the endpoint, plain `/mcp` or the named agent pool, serves this identity now. */
export function endpointScope(
  opts: ServerOptions,
  agentPoolName: string | undefined,
  authz: Pick<AuthorizedIdentity, "identity">,
): EndpointScope | undefined {
  if (agentPoolName === undefined && admitsMaintainer(opts, authz))
    return { access: { connectorIds: "all" }, readOnly: opts.config.readOnly, skillSources: "all" };
  const match =
    agentPoolName === undefined ? personPool(opts, authz.identity) : agentPool(opts, agentPoolName, authz.identity);
  return match
    ? {
        pool: match.name,
        access: match.pool.access,
        readOnly: presentsReadOnly(match.pool),
        skillSources: match.pool.skills ?? [],
        ...(match.pool.owner !== undefined ? { poolOwner: match.pool.owner } : {}),
      }
    : undefined;
}

/** The part of a registry view that follows from who is calling and what their endpoint serves. */
export function scopeForCaller(
  opts: ServerOptions,
  authz: Pick<AuthorizedIdentity, "identity" | "subjectKey" | "principalKey">,
  scope: EndpointScope,
): RegistryScope {
  return {
    ...scope.access,
    skillSources: scope.skillSources,
    viewer: authz.identity,
    ...(authz.subjectKey ? { subjectKey: authz.subjectKey } : {}),
    ...(authz.principalKey ? { principalKey: authz.principalKey } : {}),
    caller: {
      identity: authz.identity,
      authenticated: opts.config.auth.length > 0,
      ...(scope.pool !== undefined ? { pool: scope.pool } : {}),
      ...(scope.poolOwner !== undefined ? { poolOwner: scope.poolOwner } : {}),
    },
  };
}

/**
 * The connectors of this person's pool that their connector members also
 * admit, with each one's grant owner when it admits them too: what a pool
 * member may ever manage, and only their personal ones among these.
 */
export function memberConnectors(
  opts: ServerOptions,
  identity: Readonly<AuthenticatedIdentity>,
): "all" | ReadonlySet<string> {
  const ids = new Set<string>();
  const pool = personPool(opts, identity)?.pool;
  if (!pool) return ids;
  if (pool.access.connectorIds === "all") return "all";
  for (const id of pool.access.connectorIds) {
    if (!opts.registry.connectorAdmits(id, identity)) continue;
    ids.add(id);
    const owner = opts.registry.grantOwner(id);
    if (opts.registry.connectorAdmits(owner, identity)) ids.add(owner);
  }
  return ids;
}

/**
 * Whether this identity may start, finish, or remove a connector's auth
 * Only an interactive person ever may; an agent or any other machine
 * credential manages nothing. Shared auth is deployment-wide, so it takes a
 * maintainer. A personal connector takes a stable principal that is a
 * maintainer, whose plain `/mcp` includes it, or a member of the pool that
 * contains it or a connector using its grant, and either way one the
 * `members` of the connector and of its grant owner admit; it is
 * always the caller's own partition, which callers bind by principal. Every path that issues a link, starts,
 * completes, or disconnects auth, or writes a credential, asks this.
 */
export function mayManageConnector(
  opts: ServerOptions,
  authz: AuthorizedIdentity,
  connector: { id: string; authScope?: "shared" | "personal" },
): boolean {
  const identity = authz.identity;
  if (!identity.interactive || identity.agent !== undefined || !identity.principal) return false;
  if (connector.authScope !== "personal") return isMaintainer(opts.maintainers, identity);
  if (!opts.registry.connectorAdmits(connector.id, identity)) return false;
  if (!opts.registry.connectorAdmits(opts.registry.grantOwner(connector.id), identity)) return false;
  if (isMaintainer(opts.maintainers, identity)) return true;
  const pools = memberConnectors(opts, identity);
  return pools === "all" || pools.has(connector.id);
}

/** Agent token list, issue, rotate, and revoke: an interactive maintainer only. */
export function managesAgentTokens(opts: ServerOptions, authz: AuthorizedIdentity): boolean {
  return (
    authz.identity.interactive && authz.identity.agent === undefined && isMaintainer(opts.maintainers, authz.identity)
  );
}

/**
 * Activity reads: a maintainer principal, interactive or not. Members
 * and agents read none, and an open deployment has no maintainer.
 */
export function readsActivity(opts: ServerOptions, authz: AuthorizedIdentity): boolean {
  return isMaintainer(opts.maintainers, authz.identity);
}

/** Preserve refreshed browser cookies on the redirect or completion page. */
export function withSessionCookies(response: Response, cookies?: readonly string[]): Response {
  if (!cookies?.length) return response;
  const headers = new Headers(response.headers);
  for (const cookie of cookies) headers.append("Set-Cookie", cookie);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}
