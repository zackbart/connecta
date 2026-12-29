import { assertKnownOptions, keys, optionsOf } from "./config-schema.js";
import type { OperatorSurface } from "./module-contracts.js";
import { routeUi } from "./routes/ui.js";
import { forwardsPrincipal } from "./request-principal.js";
import { routeCredentials } from "./routes/credentials.js";
import { routeOAuthManagement } from "./routes/oauth-management.js";
import { uiData } from "./routes/ui-data.js";
import { runEdge } from "./runtime/run.js";
import type { CredentialVault } from "./credential-contract.js";
import { type DeferredWork } from "./connector-scope.js";
import {
  type CredentialManagementCapability,
  type UiData,
  type UiProblem,
  type UiToolSafety,
} from "./operator-ui/model.js";
import {
  OPERATOR_UI_STYLE_PATH,
  OPERATOR_UI_SCHEME_PATH,
  OPERATOR_UI_SCRIPT_PATH,
  OPERATOR_UI_NOTICES_PATH,
} from "./operator-ui/generated.js";
import type { RegistryView } from "./registry.js";
import type { ConnectaBranding, ConnectaTheme, Connector, ConnectorStatus, ToolDef, UiAuthConfig } from "./types.js";

export {
  filterUiConnectors,
  type CredentialManagementCapability,
  type UiConnector,
  type UiData,
} from "./operator-ui/model.js";

import { brandMark, escapeHtml, isSafeHttpsUrl, renderPage, resolveBranding } from "./branding.js";
export { CONNECTA_FAVICON_SVG, resolveBranding, isSafeHttpUrl, isSafeHttpsUrl, isSafeIconHref } from "./branding.js";
export type OperatorPage = import("./operator-ui/contract.js").OperatorPage;

const OPERATOR_PAGE_LABELS: Readonly<Record<OperatorPage, string>> = {
  overview: "Overview",
  endpoints: "Endpoints",
  connections: "Connectors",
  connector: "Connector",
  settings: "Settings",
  tokens: "Tokens",
  activity: "Activity",
};

export function operatorPageForPath(path: string): OperatorPage | undefined {
  if (path === "/") return "overview";
  if (path === "/endpoints") return "endpoints";
  if (path === "/connectors") return "connections";
  if (/^\/connectors\/[a-z0-9_-]+$/.test(path)) return "connector";
  if (path === "/tools") return "connections";
  if (path === "/access") return "endpoints";
  if (path === "/config" || path === "/settings") return "settings";
  if (path === "/tokens") return "tokens";
  if (path === "/activity") return "activity";
  return undefined;
}

export function operatorPageTitle(page: OperatorPage, configuredTitle: string): string {
  return `${OPERATOR_PAGE_LABELS[page]} · ${configuredTitle}`;
}

/** Report the verdict the registry stored, independent of whether an endpoint is read-only. */
export function uiToolSafety(definition: ToolDef): UiToolSafety {
  if (definition.classification === "read") return "runs_in_programs";
  return "needs_approval";
}

/**
 * The fix-prompt key for a connector that is not usable. Chosen from the
 * status state and the connector's declared auth shape — configuration, never
 * the status message, which can carry a downstream error body.
 */
export function uiProblemFor(
  connector: Pick<Connector, "credential" | "startAuth">,
  status: ConnectorStatus["state"],
  observed: { credentialDrift: boolean; catalogFailed: boolean },
): UiProblem | undefined {
  if (observed.credentialDrift) return "credential_mismatch";
  if (status === "credential_required") return "credential_required";
  if (status === "error") return "connector_unavailable";
  if (status === "auth_required") {
    if (forwardsPrincipal(connector)) return "caller_refused";
    if (connector.startAuth) return "oauth_required";
    return connector.credential ? "credential_required" : "auth_required";
  }
  return observed.catalogFailed ? "catalog_failed" : undefined;
}

export function credentialManagementCapability(input: {
  eligibleOperator: boolean;
  hasCredentialSlots: boolean;
  hasCredentialVault: boolean;
}): CredentialManagementCapability {
  if (!input.eligibleOperator) return "requires_operator";
  if (!input.hasCredentialSlots) return "no_slots";
  if (!input.hasCredentialVault) return "vault_not_configured";
  return "available";
}

/**
 * Build the read-only status payload served at `/ui/data`. Broken connectors are
 * isolated: they surface status "error" with an empty tool list rather than
 * failing the whole payload.
 */
export async function buildUiData(
  registry: RegistryView,
  baseUrl: string,
  serverInfo: { name: string; version: string },
  credentialVault?: CredentialVault,
  activityEnabled = false,
  credentialManagement: CredentialManagementCapability = credentialVault ? "available" : "requires_operator",
  defer?: DeferredWork,
  oauthManagement = false,
  discoveryConcurrency?: number,
  personalCredentialOwner?: string,
  detailOptions: {
    mayManage?: (id: string) => boolean;
    timeoutMs?: number;
    signal?: AbortSignal;
  } = {},
): Promise<UiData> {
  return runEdge(
    uiData(registry, baseUrl, {
      serverInfo,
      credentialVault,
      activityEnabled,
      credentialManagement,
      defer,
      oauthManagement,
      discoveryConcurrency,
      personalCredentialOwner,
      ...detailOptions,
    }),
  );
}

function jsonForInlineScript(value: unknown): string {
  return JSON.stringify(value).replaceAll("<", "\\u003c").replaceAll(">", "\\u003e").replaceAll("&", "\\u0026");
}

/**
 * Every operator page serves this same data-free shell. Connector, credential,
 * and activity data arrives only through the authenticated `/ui/*` APIs.
 */
export function renderUiHtml(
  uiAuth?: UiAuthConfig,
  mcpUrl = "/mcp",
  branding?: ConnectaBranding,
  /** @deprecated Scripts load from same-origin assets; ignored. */
  _nonce?: string,
  page: OperatorPage = "endpoints",
): string {
  const clerk = uiAuth?.kind === "clerk" ? uiAuth : undefined;
  const clerkScriptOrigin = clerk && isSafeHttpsUrl(clerk.frontendApiUrl) ? clerk.frontendApiUrl : undefined;
  const auth = clerk
    ? {
        kind: clerk.kind,
        publishableKey: clerk.publishableKey,
        ...(clerkScriptOrigin ? { frontendApiUrl: clerkScriptOrigin } : {}),
        ...(isSafeHttpsUrl(clerk.signInUrl) ? { signInUrl: clerk.signInUrl } : {}),
        ...(isSafeHttpsUrl(clerk.signUpUrl) ? { signUpUrl: clerk.signUpUrl } : {}),
      }
    : (uiAuth ?? { kind: "bearer" as const });
  const brand = resolveBranding(branding);

  const clerkScript =
    clerk && clerkScriptOrigin
      ? `<script crossorigin="anonymous" data-clerk-publishable-key="${escapeHtml(clerk.publishableKey)}" src="${escapeHtml(clerkScriptOrigin)}/npm/@clerk/clerk-js@6/dist/clerk.browser.js"></script>`
      : "";

  return renderPage(branding, {
    title: operatorPageTitle(page, brand.pageTitle),
    uiMounted: true,
    operatorShell: true,
    styles: "",
    head:
      `<script src="${OPERATOR_UI_SCHEME_PATH}"></script>` +
      `<link rel="stylesheet" href="${OPERATOR_UI_STYLE_PATH}"><link rel="license" href="${OPERATOR_UI_NOTICES_PATH}">` +
      clerkScript,
    skipTo: { id: "operatorContent", label: "Skip to operator page" },
    mastheadEnd: '<div id="operatorNav"></div>',
    body: `
<main id="operatorContent" class="page shell" tabindex="-1">
  <div class="lead">
    <h1>${OPERATOR_PAGE_LABELS[page]}</h1>
    <div class="lead-copy">
      <p>${escapeHtml(brand.description)}</p>
      <noscript><p class="msg">Operator pages need JavaScript. Agents connect at
      <span class="mono">/mcp</span>.</p></noscript>
    </div>
  </div>
</main>
`,
    tail: `<script id="operatorConfig" type="application/json">${jsonForInlineScript({
      auth,
      mcpUrl,
      initialPage: page,
      schemePinned: brand.theme.colorScheme !== "system",
      titleSuffix: brand.pageTitle,
      productName: brand.productName,
      brandMark: brandMark(branding, true),
      productDescription: brand.description,
    })}</script><script defer src="${OPERATOR_UI_SCRIPT_PATH}"></script>`,
  });
}

function ownsOperatorPath(reserved: readonly string[], path: string): boolean {
  if (path === "/activity" || path === "/tokens") return true;
  return reserved.some((pattern) =>
    pattern.endsWith("/*") ? path.startsWith(pattern.slice(0, -1)) : path === pattern,
  );
}

const OPERATOR_UI_OPTIONS = optionsOf<{ branding?: ConnectaBranding }>()({
  branding: optionsOf<ConnectaBranding>()({
    ...keys("productName", "productUrl", "ownerName", "ownerUrl", "description", "pageTitle", "themeColor"),
    favicon: optionsOf<NonNullable<ConnectaBranding["favicon"]>>()(keys("svg", "ico", "href")),
    theme: optionsOf<ConnectaTheme>()(keys("accent", "radius", "fontFamily", "monoFamily", "colorScheme")),
  }),
});

/** Mount the connection UI without enabling any storage or activity module. */
export function operatorUi(options: { branding?: ConnectaBranding } = {}): OperatorSurface {
  options = assertKnownOptions(options, "operatorUi()", OPERATOR_UI_OPTIONS);
  const reservedPaths = [
    "/",
    "/endpoints",
    "/connectors",
    "/connectors/*",
    "/tools",
    "/access",
    "/config",
    "/settings",
    "/ui",
    "/ui/*",
    "/favicon.svg",
    "/favicon.ico",
  ];
  return {
    ...options,
    reservedPaths,
    credentialHandoffUrl(baseUrl) {
      return new URL("/", baseUrl).toString();
    },
    async handle(context) {
      if (!ownsOperatorPath(reservedPaths, context.path)) return null;
      const tokenResponse = await context.opts.config.accessTokens?.handle(context);
      if (tokenResponse) return tokenResponse;
      const routes = [...(context.opts.config.vault ? [routeCredentials] : []), routeOAuthManagement, routeUi];
      for (const route of routes) {
        const response = await route(context);
        if (response) {
          if (operatorPageForPath(context.path) || context.path === "/ui") {
            response.headers.set("X-Frame-Options", "DENY");
            if (!response.headers.has("Content-Security-Policy")) {
              response.headers.set("Content-Security-Policy", "frame-ancestors 'none'");
            }
          }
          return response;
        }
      }
      return context.opts.config.activity?.handle(context) ?? null;
    },
  };
}

export type {
  OperatorUiContract,
  OperatorUiContractV2,
  OperatorConnections,
  OperatorDelegatedConnector,
  OperatorRole,
  OperatorMember,
  OperatorPoolV2,
  OperatorRootEndpoint,
  OperatorMemberConnector,
  OperatorMemberManage,
  OperatorAgent,
  OperatorSharedSource,
  OperatorRunsAs,
  OperatorConnectorPoolCell,
  OperatorConnectorOverlay,
  OperatorTool,
  OperatorGrant,
  OperatorLastCall,
} from "./operator-ui/contract.js";
