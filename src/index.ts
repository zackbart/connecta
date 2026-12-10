import { deploymentRoutes } from "./agent-routes.js";
import { describeConfigSources } from "./config-value-sources.js";
import { credentialTestRule, describeCredentialTestMismatch } from "./credential-rules.js";
import { Registry } from "./registry.js";
import { secretSourceMap } from "./secret-resolution.js";
import { declaresSelfHostedClient } from "./auth/downstream-client-metadata.js";
import { isConnectorId, parseConnectorAccess, parseWriteGrants, POOL_NAME_RE, withWrites } from "./connector-access.js";
import type { ConnectorAccess } from "./connector-access.js";
import type { ToolAccess } from "./registry.js";
import type { IdentityReference } from "./types.js";
import { assertsAgents } from "./agent-identity.js";
import { ConfigError } from "./config-schema.js";
import {
  memberContext,
  assertOnePoolPerPerson,
  resolveConnectorMembers,
  resolveMaintainers,
  resolvePoolMembers,
  type Member,
  type MemberContext,
  type ResolvedPool,
} from "./membership.js";
import { accountRestrictionOf, resolveAccountPeople } from "./oauth-account.js";
import { createFetchHandler } from "./server.js";
import { droppedBrandingUrls, droppedThemeTokens, droppedUiAuthUrls } from "./branding.js";
import { readConfig, type ConnectaConfig, type ResolvedConfig } from "./config.js";
import { describeConfig, type ConnectaConfigDescription } from "./describe-config.js";
export { customExecutor, type CustomExecutorOptions } from "./executor-contract.js";
import { AdmissionController, executorName, isAdmittingExecutor, withExecutorAdmission } from "./executor-admission.js";
export type { AccessTokensModule, ActivityModule, OperatorSurface } from "./module-contracts.js";
export type {
  CredentialVault,
  CredentialMetadata,
  CredentialBinding,
  CredentialBindings,
} from "./credential-contract.js";
export { SecretSourceError } from "./secret-source.js";
export type { SecretSource, SecretSourceFailure, SecretReferenceCheck, SecretResolveOptions } from "./secret-source.js";
export { defineConfig } from "./config.js";
export type {
  AdmissionPoolConfig,
  ConnectaAdmissionConfig,
  ConnectaCallsConfig,
  ConnectaConfig,
  ConnectaDiscoveryConfig,
  ConnectaExecuteConfig,
  ConnectaPoolConfig,
  ConnectaResultsConfig,
  RequestAdmissionConfig,
} from "./config.js";
export type { MemberRef } from "./membership.js";
export type {
  ConfigValueSource,
  ConnectaConfigDescription,
  DescribedConnector,
  DescribedMember,
  DescribedLimit,
} from "./describe-config.js";
export interface Connecta {
  /** Web-standard fetch handler. Usable as `export default { fetch: connecta.fetch }`. */
  fetch: (request: Request, env?: unknown, ctx?: unknown) => Promise<Response>;
  registry: Registry;
  /**
   * A secret-free snapshot of the configuration this deployment runs with,
   * built once at construction: limits and where each came from, auth
   * providers, maintainers, agents, pools, modules, and every connector's source,
   * endpoint, auth mode, and static tools. Header values, keys, client
   * secrets, credentials, and functions never appear. The same object is
   * returned on every call.
   */
  describeConfig: () => ConnectaConfigDescription;
  /** Drain and release configured executor resources. Idempotent. */
  close: () => Promise<void>;
}

/**
 * Validate declared pools against the connector set and the members against
 * auth and agents. Everything checkable at construction throws here: a
 * malformed name, an unparseable grant, an unknown connector id, a tool
 * address on an `api()` connector whose static catalog lacks it, and an empty,
 * ambiguous, unknown, or repeated member. Remote catalogs load lazily, so
 * their addresses are checked at catalog load instead and stay unreachable
 * until they match.
 */
function resolvePools(
  pools: ResolvedConfig["pools"],
  inherited: { readOnly: boolean; authElicitation: boolean },
  registry: Registry,
  members: MemberContext,
): Map<string, ResolvedPool> {
  const resolved = new Map<string, ResolvedPool>();
  if (!pools) return resolved;
  // The schema has already refused a pool that is not an object, a missing or
  // non-array `tools` or `members`, and a misspelled key; the retired `grant`
  // is refused there with its replacement named.
  for (const [name, pool] of Object.entries(pools)) {
    if (!POOL_NAME_RE.test(name)) {
      throw new Error(`ConnectaConfig.pools: pool name "${name}" must match [a-z0-9_-]+`);
    }
    let access: ConnectorAccess;
    try {
      access = parseConnectorAccess(pool.tools);
    } catch {
      throw new Error(`ConnectaConfig.pools.${name}: tools must be connector ids or connector.tool addresses`);
    }
    if (access.connectorIds === "all") {
      throw new Error(`ConnectaConfig.pools.${name}: a pool must name at least one connector or tool`);
    }
    for (const id of access.connectorIds) {
      const connector = registry.getConnector(id);
      if (!connector) {
        throw new Error(`ConnectaConfig.pools.${name}: unknown connector "${id}"`);
      }
      const granted = access.toolAccess?.get(id);
      if (!granted || !connector.staticTools) continue;
      const known = new Set(connector.staticTools.map((tool) => tool.name));
      for (const tool of granted) {
        if (!known.has(tool)) {
          throw new Error(`ConnectaConfig.pools.${name}: connector "${id}" has no tool "${tool}"`);
        }
      }
    }
    const poolReadOnly = pool.readOnly ?? inherited.readOnly;
    if (pool.writes !== undefined) {
      access = withWrites(access, resolveWriteGrants(name, pool.writes, poolReadOnly, registry));
    }
    if (access.connectorIds.length === 0) {
      throw new Error(`ConnectaConfig.pools.${name}: a pool must name at least one connector or tool`);
    }
    const unlisted = pool.unlisted === undefined ? undefined : resolveUnlisted(name, pool.unlisted, access);
    const skills = pool.skills === undefined ? undefined : resolvePoolSkills(name, pool.skills, registry);
    const path = `ConnectaConfig.pools.${name}.members`;
    if (pool.members.length === 0) {
      throw new ConfigError(`${path} is empty; a pool serves only its members, so list at least one.`);
    }
    if (pool.executeCode !== undefined && pool.surface !== "native") {
      throw new ConfigError(
        `ConnectaConfig.pools.${name}.executeCode needs surface: "native"; the meta surface always includes execute_code.`,
      );
    }
    // A pool inherits the deployment value unless it sets its own, either way.
    resolved.set(
      name,
      Object.freeze({
        access,
        readOnly: poolReadOnly,
        authElicitation: pool.authElicitation ?? inherited.authElicitation,
        members: Object.freeze(resolvePoolMembers(pool.members, path, members)),
        ...(unlisted ? { unlisted } : {}),
        ...(skills ? { skills } : {}),
        ...(pool.owner !== undefined ? { owner: pool.owner.trim() } : {}),
        ...(pool.description !== undefined ? { description: pool.description.trim() } : {}),
        ...(pool.surface === "native" ? { native: { executeCode: pool.executeCode ?? true } } : {}),
      }),
    );
  }
  return resolved;
}

function resolveWriteGrants(
  name: string,
  writes: readonly unknown[],
  readOnly: boolean,
  registry: Registry,
): ToolAccess {
  const path = `ConnectaConfig.pools.${name}.writes`;
  if (!readOnly) {
    throw new ConfigError(
      `${path} needs readOnly: true. A writable pool already serves every write its tools reach; list the exact addresses in tools instead.`,
    );
  }
  if (writes.length === 0) throw new ConfigError(`${path} is empty; omit it instead.`);
  const whole = writes.findIndex(isConnectorId);
  if (whole >= 0) {
    throw new ConfigError(
      `${path}[${whole}] names the whole connector "${String(writes[whole])}". List exact connector.tool addresses, so a write the vendor adds later stays refused.`,
    );
  }
  let grants: ToolAccess;
  try {
    grants = parseWriteGrants(writes);
  } catch {
    throw new ConfigError(`${path} must list exact connector.tool addresses.`);
  }
  for (const [id, tools] of grants) {
    const connector = registry.getConnector(id);
    if (!connector) throw new ConfigError(`${path}: unknown connector "${id}".`);
    if (!connector.staticTools) continue;
    const known = new Set(connector.staticTools.map((tool) => tool.name));
    for (const tool of tools) {
      if (!known.has(tool)) throw new ConfigError(`${path}: connector "${id}" has no tool "${tool}".`);
    }
  }
  return grants;
}

function resolveUnlisted(name: string, value: readonly unknown[], access: ConnectorAccess): ReadonlySet<string> {
  const path = `ConnectaConfig.pools.${name}.unlisted`;
  if (value.length === 0) throw new ConfigError(`${path} is empty; omit it instead.`);
  const ids = new Set<string>();
  value.forEach((id, index) => {
    if (typeof id !== "string" || access.connectorIds === "all" || !access.connectorIds.includes(id)) {
      throw new ConfigError(`${path}[${index}] must be a connector id this pool's tools or writes reach.`);
    }
    if (ids.has(id)) throw new ConfigError(`${path}[${index}] repeats "${id}".`);
    ids.add(id);
  });
  return ids;
}

function resolvePoolSkills(name: string, value: readonly unknown[], registry: Registry): readonly string[] {
  const path = `ConnectaConfig.pools.${name}.skills`;
  if (value.length === 0) throw new ConfigError(`${path} is empty; omit it instead.`);
  const known = new Set(registry.listSkillSources().map((source) => source.id));
  const ids: string[] = [];
  for (let index = 0; index < value.length; index++) {
    const id = value[index];
    if (typeof id !== "string" || !known.has(id))
      throw new ConfigError(`${path}[${index}] must be the id of a source in ConnectaConfig.skills.`);
    if (ids.includes(id)) throw new ConfigError(`${path}[${index}] repeats "${id}".`);
    ids.push(id);
  }
  return Object.freeze(ids);
}

/**
 * Connector `members` (#1377) must not leak the connector or strand its auth.
 * A self-hosted client metadata document is public at a path named by the
 * connector id, so a restricted connector registers its OAuth client
 * statically or by a document hosted elsewhere. A restricted shared OAuth
 * connector needs some maintainer able to connect it: one it lists, who sees
 * it at plain `/mcp`, or the operator UI, which administers every connector.
 */
function assertConnectorMembersManageable(
  config: ResolvedConfig,
  connectorMembers: ReadonlyMap<string, readonly Member[]>,
  maintainers: readonly IdentityReference[],
): void {
  for (const connector of config.connectors) {
    const listed = connectorMembers.get(connector.id);
    if (!listed) continue;
    const path = `Connector(${JSON.stringify(connector.id)}).members`;
    if (declaresSelfHostedClient(connector))
      throw new ConfigError(
        `${path} needs auth.client or auth.clientMetadataUrl; a self-hosted client document is public.`,
      );
    if (
      connector.authScope !== "personal" &&
      connector.startAuth &&
      !config.ui &&
      !listed.some((m) => m.kind === "human" && maintainers.some((x) => x.namespace === m.namespace && x.id === m.id))
    )
      throw new ConfigError(`${path} lists no maintainer and ui is unset, so no one can connect it.`);
  }
}

/** Construction warnings for valid but usually unintended deployment choices. */
function warnInsecureConfig(config: ResolvedConfig): void {
  const { auth: inboundAuth, logger } = config;
  const oauthConnectors = config.connectors.filter((c) => c.finishAuth);
  const hasCredentialConnector = config.connectors.some((c) => c.credential);

  // Static API headers can carry secrets without declaring credential hooks.
  // Any configured connector warrants the open-deployment warning.
  if (inboundAuth.length === 0 && config.connectors.length > 0) {
    logger.warn(
      "[connecta] running with no inbound authentication: any caller can " +
        "invoke every shared connector. " +
        (hasCredentialConnector || oauthConnectors.length > 0
          ? "Configured credentials and downstream OAuth grants are exposed to those calls. "
          : "") +
        "Configure Clerk, Cloudflare Access on Workers, or accessTokens(storage) to gate access.",
    );
  }

  // Unset publicUrl: everything built from the deployment's own URL follows the
  // inbound request, whose Host (and X-Forwarded-Proto on Node) the caller
  // chooses. Clerk without any publicUrl has already refused construction.
  if (!config.publicUrl && (oauthConnectors.length > 0 || inboundAuth.length > 0)) {
    logger.warn(
      "[connecta] publicUrl is unset: the URLs this deployment hands out, including " +
        "protected-resource metadata, authorization handoffs and the downstream OAuth " +
        "redirect_uri, are derived per-request from the inbound Host header (and " +
        "X-Forwarded-Proto on Node). A caller who controls those can point them at " +
        "their own host and, with OAuth connectors, capture the authorization code. " +
        "Set `publicUrl` to a fixed https origin.",
    );
  }

  // Branding URLs that failed their scheme gate. Rendering silently falls back
  // (a bad URL must not take the page down), so this warning is the only way an
  // operator learns their value never reached the page.
  const dropped = droppedBrandingUrls(config.ui?.branding);
  if (dropped.length > 0) {
    logger.warn(
      `[connecta] branding ${dropped.join(", ")} dropped: a branding URL is ` +
        "used as an href, so it must be an absolute http(s) URL (favicon.href " +
        "may also be a root-relative path). The default is rendered instead.",
    );
  }

  // Theme tokens are written into a `:root` block, so each is gated
  // syntactically and a rejected value takes the stylesheet's default. Same
  // reason as the branding URLs above: the page still renders, so without this
  // line the only evidence is that the operator's color never showed up.
  const droppedTheme = droppedThemeTokens(config.ui?.branding?.theme);
  if (droppedTheme.length > 0) {
    logger.warn(
      `[connecta] branding ${droppedTheme.join(", ")} dropped: accent must be ` +
        "a hex color, radius a CSS length, the font families a plain " +
        "font-family list, and colorScheme one of system/light/dark. The " +
        "default is rendered instead.",
    );
  }

  // Operator shells render exactly one provider's browser sign-in config — the
  // first that offers one, matching the server route's `find` — and that
  // provider's URLs reach the browser: frontendApiUrl as the loader's
  // `<script src>`, signInUrl/signUpUrl as the addresses ClerkJS navigates to.
  // Gate-or-drop like a branding href: rendering drops a rejected value and the
  // operator page then reports that Clerk could not load or quietly signs in
  // through Clerk's defaults — both confusing symptoms without this line naming
  // the cause. Checking only the rendered provider keeps the claim true — a
  // later provider's uiAuth never reaches the page, so there is nothing there
  // to warn about.
  const uiAuthProvider = inboundAuth.find((provider) => provider.uiAuth);
  const droppedUiAuth = droppedUiAuthUrls(uiAuthProvider?.uiAuth);
  if (uiAuthProvider && droppedUiAuth.length > 0) {
    logger.warn(
      `[connecta] inbound auth provider "${uiAuthProvider.kind}" had ` +
        `${droppedUiAuth.join(", ")} dropped: every uiAuth URL reaches the ` +
        "browser — as the sign-in loader's source, or as a place Clerk sends " +
        "the operator — so each must be an absolute https URL. A dropped " +
        "value reaches no part of the page: without frontendApiUrl the operator shell renders " +
        "no loader and cannot start a sign-in, and without signInUrl/signUpUrl " +
        "it signs in through Clerk's defaults.",
    );
  }

  // A credential test hook that cannot test the declared credential shape.
  // The shape picks the hook (see `credentialTestRule`) and the other one is
  // never substituted, so the connection offers no Test action in the operator
  // UI and the route answers 400. Without this line the only way to discover
  // the mistake is to click a button that isn't there.
  for (const connector of config.connectors) {
    const { mismatch } = credentialTestRule(connector);
    if (!mismatch) continue;
    logger.warn(
      `[connecta] connector "${connector.id}" cannot test its credential: ` +
        `${describeCredentialTestMismatch(mismatch)}. The connection in the operator UI offers no Test ` +
        `action and POST /ui/credentials/${connector.id}/test answers 400 ` +
        "until the matching hook is implemented.",
    );
  }

  // OAuth connectors whose callback cannot perform a state/CSRF check. The
  // public route refuses every callback for these connectors rather than hand
  // an unverified code to finishAuth, so this warning explains why auth cannot
  // complete instead of describing a vulnerability the server permits.
  for (const connector of oauthConnectors) {
    if (!connector.verifyState) {
      logger.warn(
        `[connecta] connector "${connector.id}" has an OAuth callback with no ` +
          `state/CSRF check: /oauth/callback/${connector.id} refuses every ` +
          "callback rather than exchange an unverified code. Implement " +
          "`verifyState` to complete authorization.",
      );
    }
  }
}

export function createConnecta(config: ConnectaConfig): Connecta {
  // Every structural check runs here, before any work: what comes back is the
  // configuration the deployment runs with, defaults applied once.
  const { input, resolved } = readConfig(config);
  const routes = deploymentRoutes(config);
  const { logger } = resolved;
  const storage = resolved.storage;
  const members = memberContext(resolved.auth, resolved.agents);
  const connectorMembers = new Map<string, readonly Member[]>();
  for (const connector of resolved.connectors) {
    if (connector.members === undefined) continue;
    connectorMembers.set(
      connector.id,
      resolveConnectorMembers(connector.members, connector.id, connector.authScope, members),
    );
  }
  const registry = new Registry([...resolved.connectors], {
    connectorMembers,
    storage,
    logger,
    publicUrl: resolved.publicUrl,
    oauthClientName: resolved.serverInfo.name,
    credentialVault: resolved.vault,
    credentialUi: Boolean(resolved.ui),
    catalogDriftActivity: resolved.activity?.store
      ? {
          sink: resolved.activity.store,
          recordChange: resolved.activity.recordChange,
          serverInfo: resolved.serverInfo,
          ...(resolved.activity.deploymentId !== undefined ? { deploymentId: resolved.activity.deploymentId } : {}),
        }
      : undefined,
    toolCacheTtlSeconds: resolved.discovery.catalogTtlSeconds,
    catalogMinTtlSeconds: resolved.discovery.catalogMinTtlSeconds,
    catalogZeroTtlSeconds: resolved.discovery.catalogZeroTtlSeconds,
    catalogMaxTtlSeconds: resolved.discovery.catalogMaxTtlSeconds,
    maxResultBytes: resolved.calls.maxResultBytes,
    results: resolved.results,
    classification: resolved.classification,
    routes,
    skillSources: resolved.skills,
    secretSources: secretSourceMap(resolved.secretSources),
  });
  const maintainers = resolveMaintainers(
    input.maintainers,
    resolved.auth.some((provider) => !assertsAgents(provider)),
    members,
  );
  assertConnectorMembersManageable(resolved, connectorMembers, maintainers);
  const pools = resolvePools(resolved.pools, resolved, registry, members);
  for (const connector of resolved.connectors) {
    const restriction = accountRestrictionOf(connector);
    if (restriction)
      resolveAccountPeople(
        restriction,
        members.interactiveNamespaces,
        `Connector "${connector.id}" oauth.account.allow`,
      );
  }
  assertOnePoolPerPerson(pools, maintainers);
  warnInsecureConfig(resolved);
  const requestAdmission = new AdmissionController(resolved.admission.requests);
  let codeAdmission: AdmissionController | undefined;
  let executor = resolved.executor;
  if (executor.deadlineMs !== undefined && executor.deadlineMs >= resolved.execute.watchdogMs) {
    logger.warn(
      `[connecta] The executor's ${executor.deadlineMs}ms deadline does not end before execute.watchdogMs ` +
        `(${resolved.execute.watchdogMs}ms), so programs end at the watchdog. Raise execute.watchdogMs ` +
        "above it if your MCP clients allow requests that long.",
    );
  }
  // Read the identity off the configured executor, before any wrapper hides
  // it behind an anonymous object literal.
  const configuredExecutorName = executorName(executor);
  const executorAdmits = isAdmittingExecutor(executor);
  if (!executorAdmits) {
    codeAdmission = new AdmissionController(resolved.admission.code);
    executor = withExecutorAdmission(executor, codeAdmission);
  } else if (input.admission?.code) {
    logger.warn(
      "[connecta] admission.code is ignored because the configured executor " +
        "implements acquire() and owns its admission pool; configure that " +
        "executor's concurrency and queue options instead.",
    );
  }
  // Built once, from values construction already validated; never per call.
  const description = describeConfig({
    registry,
    raw: input,
    config: resolved,
    maintainers,
    pools,
    executorName: configuredExecutorName,
    executorAdmits,
  });
  const handler = createFetchHandler({
    config: resolved,
    configDescription: description,
    configValueSources: describeConfigSources(description, input),
    registry,
    maintainers,
    pools,
    executor,
    executorName: configuredExecutorName,
    requestAdmission,
    routes,
  });
  let closePromise: Promise<void> | undefined;
  return {
    fetch: (request, _env, ctx) =>
      handler(
        request,
        ctx && typeof (ctx as { waitUntil?: unknown }).waitUntil === "function"
          ? (ctx as import("./routes/shared.js").RuntimeExecutionContext)
          : undefined,
      ),
    registry,
    describeConfig: () => description,
    close: async () => {
      closePromise ??= Promise.resolve().then(async () => {
        requestAdmission.close();
        codeAdmission?.close();
        registry.closeCallAdmission();
        await resolved.executor.close?.();
      });
      await closePromise;
    },
  };
}
export { remoteMcp } from "./connectors/remote-mcp.js";
export { api } from "./connectors/api.js";
export { inlineSkills, type InlineSkillFiles, type SkillSource } from "./skill-sources.js";
export { keys, optionsOf, array, opaque, instance, strings, variants } from "./config-schema.js";
export { defineProvider, PROVIDER_COMMON } from "./provider.js";
export type {
  ProviderContext,
  ProviderDefinition,
  ProviderFactory,
  ProviderGuideBlocks,
  ProviderGuideInput,
  ProviderKitFacts,
  ProviderOptions,
  ProviderSkill,
} from "./provider.js";
export { ConnectorCallError } from "./errors.js";
export type { ConnectorCallErrorCode, CallErrorDetails } from "./errors.js";
// The same argument validation api() performs, usable by connectors that
// implement the Connector interface directly. Returns the error rather than
// throwing so the caller decides what to do with it.
export { validateToolInput } from "./validate.js";
export type { ValidateToolInputOptions } from "./validate.js";
export { memoryStorage } from "./storage/memory.js";
export { CONNECTA_VERSION } from "./version.js";
export type {
  GuestApi,
  GuestResourceResult,
  GuestResult,
  GuestResultPage,
  GuestBlock,
  GuestNativeBlock,
} from "./guest-types.js";
// Registry is reachable through `Connecta.registry`, so its type is public;
// the class itself, the credential vault, and the meta-tool/sandbox factories
// are internal factoring and are deliberately not part of the API surface.
export type { Registry } from "./registry.js";

export type {
  RemoteMcpOptions,
  RemoteMcpAuth,
  RemoteMcpRequestAuth,
  RemoteMcpCallerAuth,
  RemoteMcpRedirectPolicy,
} from "./connectors/remote-mcp.js";
export type {
  AgentRequestPrincipal,
  HumanRequestPrincipal,
  PrincipalForwarding,
  PrincipalRequestToken,
  RequestPrincipal,
  RequestPrincipalPolicy,
  RequestToken,
  RequestTokenInput,
} from "./request-token.js";
export type {
  ApiForwardCaller,
  ApiHandlerContext,
  ApiOAuthAccess,
  ApiOAuthClientAuthentication,
  ApiOAuthConfig,
  ApiOptions,
  ApiTool,
} from "./connectors/api.js";
export type {
  ApiOAuthAccountCheck,
  OAuthAccount,
  OAuthAccountRule,
  OAuthAccountRules,
  OAuthExchangedTokens,
  OAuthPersonAccounts,
  OAuthPersonalAccounts,
} from "./oauth-account.js";
export type {
  ConnectaBranding,
  ConnectaTheme,
  Connector,
  ConnectorCallAdmissionInput,
  ConnectorCallAdmissionPolicy,
  ConnectorCallAdmissionRule,
  ConnectorRollingWindowBudget,
  ConnectorCredentialAccess,
  ConnectorCredentialConfig,
  ConnectorCredentialFieldConfig,
  ConnectorCatalogPeek,
  ConnectorCredentialValues,
  AgentRouteNames,
  ConnectorContext,
  ConnectorAuthDescription,
  ConnectorDescription,
  ConnectorToolDescription,
  ConnectorAccount,
  ConnectorUsageGuide,
  ConnectorSkill,
  ConnectorSkillResourceContents,
  DescribedEndpoint,
  ConnectorStatus,
  CredentialFailureClass,
  CredentialTestResult,
  AdmittingExecutor,
  AdmissionSnapshot,
  ExecuteResult,
  Executor,
  ExecutorLease,
  ExecutorProvider,
  InboundAuth,
  InboundAuthRuntimeContext,
  UiAuthConfig,
  AuthResult,
  AuthenticatedIdentity,
  ForwardableCredential,
  IdentityReference,
  JsonSchema,
  KVStorage,
  Logger,
  ToolDef,
  ToolAnnotations,
} from "./types.js";
export type {
  ActivityActor,
  ActivityCatalogChange,
  ActivityListOptions,
  ActivityCallSource,
  ActivityOutcome,
  ActivityPage,
  ActivityReadActor,
  ActivityReadEvent,
  ActivityReader,
  ActivityReadGate,
  ActivityReadPage,
  ActivitySink,
  ActivityStore,
  AgentFriction,
  ToolCallActivityEvent,
} from "./activity.js";

export { META_TOOL_NAMES } from "./meta-tool-names.js";
