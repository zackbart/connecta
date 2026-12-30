import type { CallErrorDetails } from "./errors.js";

/** A JSON Schema object describing a tool's input. */
export type JsonSchema = Record<string, unknown>;

/**
 * Minimal key/value store — the only state connecta needs. Keys and list
 * prefixes must not contain U+0000 (NUL); adapters reject them with TypeError
 * before accessing storage. SQL TEXT results truncate at NUL on Node 22.
 */
export interface KVStorage {
  /**
   * Explicit adapter opt-in: both `set` and `compareAndSet` honor
   * `expiresAtMs`, including delayed commits. `createConnecta` rejects adapters
   * without this capability. Declare it only after implementing that contract.
   */
  readonly capabilities: { readonly absoluteExpiry: true };
  /** The live value at `key`; null when absent or expired. */
  get(key: string): Promise<string | null>;
  /**
   * Write `value`. With `opts.ttlSeconds` the entry reads as absent once that
   * many seconds pass; omitted or zero means no expiry. Shared stores must
   * create and check relative expiry with a storage-owned clock. `expiresAtMs`
   * instead sets an absolute, safe-integer epoch-millisecond expiry, including
   * for a delayed commit. Adapters must honor it without restarting a TTL at
   * commit time. Supply at most one of these options; a past absolute expiry
   * writes an already-expired value.
   */
  set(key: string, value: string, opts?: { ttlSeconds?: number; expiresAtMs?: number }): Promise<void>;
  delete(key: string): Promise<void>;
  /** Live keys beginning with `prefix`, sorted by UTF-16 code unit. */
  list(prefix: string): Promise<string[]>;
  /**
   * Atomic compare-and-set: write `next` only if the key's current value is
   * exactly `expected`, and report whether the write happened. `expected:
   * null` means "absent", and an expired entry is absent. `next: null`
   * deletes; otherwise `next` takes the relative or absolute expiry options
   * exactly as `set` would, or no expiry when both are omitted. On `false` nothing
   * changed.
   *
   * Atomic means linearizable against every other operation on the same
   * store, `set` and `delete` included: of N concurrent `compareAndSet(key,
   * null, value)` claims on an absent key, exactly one returns true.
   *
   * Required. Every subsystem that must claim a key exactly once relies on
   * it, and none of them carries a read-then-write fallback. The shipped
   * adapters are `memoryStorage()`, `d1Storage()` from
   * `@zackbart/connecta/d1`, and `sqliteStorage()` from
   * `@zackbart/connecta/sqlite`; an eventually consistent store such as
   * Cloudflare Workers KV cannot implement it and is not supported.
   */
  compareAndSet(
    key: string,
    expected: string | null,
    next: string | null,
    options?: { ttlSeconds?: number; expiresAtMs?: number },
  ): Promise<boolean>;
  /**
   * Which adapter this is, for `Connecta.describeConfig()`. The shipped
   * adapters answer `"memory"`, `"d1"`, or `"sqlite"`; any other answer, or
   * none, is described as `"custom"`. Never a path, binding, or value.
   */
  describe?(): { kind: string };
}

export interface Logger {
  debug(...args: unknown[]): void;
  info(...args: unknown[]): void;
  warn(...args: unknown[]): void;
  error(...args: unknown[]): void;
}

export interface ToolDef {
  /** Final verdict on a request-scoped published catalog entry. Never persisted. */
  classification?: "read" | "write";
  name: string;
  description?: string;
  /** Downstream display metadata retained with the catalog. */
  title?: string;
  icons?: Array<{
    src: string;
    mimeType?: string;
    sizes?: string[];
    theme?: "light" | "dark";
  }>;
  /** Downstream execution requirements, enforced even on a cached catalog. */
  execution?: { taskSupport?: "required" | "optional" | "forbidden" };
  inputSchema?: JsonSchema;
  /** Optional JSON Schema describing the tool's structured result. */
  outputSchema?: JsonSchema;
  /**
   * Standard MCP tool behavior hints plus provider-specific extensions.
   * The registry classifies tools using deployment overrides and annotations.
   * Only a stored read verdict may use call_tool; program writes
   * require a writable endpoint. Approval belongs to the host.
   */
  annotations?: ToolAnnotations;
}

export interface ToolAnnotations extends Record<string, unknown> {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

/** Inputs a connector may reduce to a non-secret admission partition key. */
export interface ConnectorCallAdmissionInput {
  toolName: string;
  args: unknown;
}

/** Exact sliding-window budget for one connector-call partition. */
export interface ConnectorRollingWindowBudget {
  kind: "rolling-window";
  /** Calls admitted during `windowMs` before another is proactively refused. */
  maxCalls: number;
  /** Width of the rolling window in milliseconds. */
  windowMs: number;
}

/**
 * One connector-level downstream call-admission rule.
 *
 * This release accepts the plural `rules` container below but enforces exactly
 * one rule. That keeps the public shape ready for providers whose concurrency
 * and budget limits eventually need different partition dimensions without
 * pretending multi-rule admission is already atomic.
 */
export interface ConnectorCallAdmissionRule {
  /** Maximum simultaneous tool calls and resource reads in one partition. */
  maxConcurrency?: number;
  /** Callers allowed to wait behind the concurrency bound. Default 32. */
  maxQueueSize?: number;
  /** Maximum concurrency-queue wait in milliseconds. Default 5,000. */
  queueTimeoutMs?: number;
  /** Retry hint for concurrency overloads. Default 1,000. */
  retryAfterMs?: number;
  /** Optional exact rolling-window call-start budget. */
  budget?: ConnectorRollingWindowBudget;
  /**
   * Derive a bounded, non-secret partition key from the tool call. Omit for
   * one connector-wide partition. Connecta retains the returned key only; it
   * never copies arguments into limiter state.
   */
  partitionKey?(input: Readonly<ConnectorCallAdmissionInput>): string;
}

/** Optional downstream call-admission policy declared by one connector. */
export interface ConnectorCallAdmissionPolicy {
  /**
   * Plural-ready policy container. Exactly one rule is supported in this
   * release; empty or multi-rule policies fail construction.
   */
  rules: readonly ConnectorCallAdmissionRule[];
  /** Maximum simultaneously retained partition states. Default 1,024. */
  maxPartitions?: number;
}

export type ConnectorCredentialValues = Record<string, string>;

/** Read-only access to the credentials assigned to one connector. */
export interface ConnectorCredentialAccess {
  /**
   * Returns one decrypted field. Omitting `field` preserves the original
   * single-credential behavior and reads the reserved `value` field.
   */
  get(field?: string): Promise<string | null>;
  /** Returns every decrypted field, or null when nothing is configured. */
  getAll(): Promise<ConnectorCredentialValues | null>;
}

/** Operator-facing description of one named credential field. */
export interface ConnectorCredentialFieldConfig {
  /** Stable field name used by connector code and the credential API. */
  name: string;
  /** Short field label, e.g. "Account email". */
  label: string;
  /** Plain-language guidance shown in the connection's credential form in the operator UI. Never include the credential itself. */
  description?: string;
  /** Input placeholder, e.g. "you@example.com". */
  placeholder?: string;
  /** Browser input type. Defaults to password. */
  inputType?: "email" | "password" | "text";
}

/** Operator-facing description of the credential set a connector needs. */
export interface ConnectorCredentialConfig {
  /** Short group or field label, e.g. "API token" or "Service credentials". */
  label: string;
  /** Plain-language guidance shown in the connection's credential form in the operator UI. Never include the credential itself. */
  description?: string;
  /** Password-field placeholder, e.g. "Paste API token". */
  placeholder?: string;
  /**
   * Named fields for multi-value authentication. Omit to retain the original
   * one-secret credential behavior.
   */
  fields?: ConnectorCredentialFieldConfig[];
}

/**
 * Why a credential test did not pass, as a typed fact with no downstream text.
 * `rejected`: the service refused the credential. `scope`: it accepted the
 * credential but refused a permission the connection needs. `unreachable`: the
 * service could not be reached or was unavailable. `timeout`: it did not
 * answer within the test's deadline. `failed`: anything else.
 */
export type CredentialFailureClass = "rejected" | "scope" | "unreachable" | "timeout" | "failed";

export interface CredentialTestResult {
  ok: boolean;
  /**
   * Shown and logged nowhere: a downstream's reply quoted here can quote the
   * credential it rejected (INV-6). The operator page shows fixed copy for
   * `ok`, and the log records only that a test failed.
   */
  message?: string;
  /**
   * Why a failed test failed. Optional: an unclassified failure is `failed`.
   * Ignored when `ok` is true.
   */
  failure?: CredentialFailureClass;
}

/**
 * How agent-facing text names Connecta's routes on the surface serving an
 * operation: `call_tool`, `call_destructive_tool`, `search_tools`,
 * `execute_code`, `authorize_connector` and `skills` on the meta surface,
 * and other wording where those tools are not listed.
 */
export interface AgentRouteNames {
  readonly search: string;
  readonly read: string;
  readonly write: string;
  readonly program: string;
  readonly authorize: string;
  readonly skills: string;
}

export interface ConnectorContext {
  /** Explicit downstream consent initiation, never set by status/catalog/calls. */
  allowAuthorization?: boolean;
  /** Storage namespaced to this connector. */
  storage: KVStorage;
  logger: Logger;
  /** Public base URL of this deployment (origin), used for OAuth callbacks. */
  baseUrl: string;
  /** Fixed deployment configuration, independent of the request Host. */
  publicUrl?: string;
  /** Deployment name used in downstream client metadata. */
  oauthClientName?: string;
  /**
   * Read-only access to this connector's human-managed credential. Present
   * only when the connector declares `credential` and the deployment configures
   * `vault`.
   */
  credential?: ConnectorCredentialAccess;
  /**
   * Identity shared by connector calls that belong to one inbound request.
   * Connectors may use it to reuse request-safe resources within that request,
   * but must never retain I/O resources beyond the scope's lifetime. For
   * probe-only scopes the core owns, `Connector.closeScope` signals that end.
   *
   * Optional for custom/test contexts; the context object itself is the scope
   * when omitted.
   */
  requestScope?: object;
  /** Best-effort cancellation signal for this connector operation. */
  signal?: AbortSignal;
  /** Runtime hook keeping a dispatched OAuth refresh alive through its commit. */
  defer?: (promise: Promise<unknown>) => void;
  /** Requested connector-operation deadline in milliseconds. */
  timeoutMs?: number;
  /**
   * Route names for text this operation writes for the agent, such as "call
   * authorize_connector" in an auth error. Connecta sets it on every context
   * it builds; build such text from it rather than spelling a tool name.
   */
  routes?: AgentRouteNames;
  /**
   * The admitted person's own inbound credential, raw, for a custom connector
   * that declares `forwardCaller` with this credential's `kind`. Present only
   * when inbound auth admitted a person whose adapter attached a credential
   * of that kind, and proven when the adapter defers its proof to first use;
   * never for an agent, an anonymous caller, a context no request admitted or
   * an `api()` handler, which gets `callerFetch` instead. Connecta registers
   * the token as a sent secret for the request, so agent output never carries
   * it, but nothing else guards it: the connector must send it only to a
   * destination the deployment controls, with `redirect: "manual"` and every
   * redirect (301, 302, 303, 307, 308) refused, and never log, store or
   * return it.
   */
  forwardedCredential?: ForwardableCredential;
}

/**
 * A signed credential inbound auth verified for a person, which a connector
 * that opts in may present to its downstream so a service behind the same
 * identity provider authenticates that person directly.
 */
export interface ForwardableCredential {
  /**
   * Which identity provider issued it, such as `"cloudflare-access"`: 1–64
   * characters from `a-z`, `0-9`, `.`, `_` and `-`, starting with a letter or
   * digit. A connector forwards only the kind it names.
   */
  readonly kind: string;
  /** The credential exactly as the person presented it: 1–16,384 visible ASCII characters, no spaces. */
  readonly token: string;
}

type ConnectorStatusState = "ok" | "per_caller" | "auth_required" | "credential_required" | "error";

/** The last agent-facing catalog read this runtime served for one connector. */
export interface CatalogAccessObservation {
  /** Fresh means the read used a live or unexpired catalog; stale means SWR. */
  state: "fresh" | "stale";
  observedAt: string;
}

export type ResourceTemplateRefusalCode = "resource_template_ambiguous" | "resource_match_budget_exceeded";

export interface ConnectorStatus {
  /** Distinct host-observed refusal codes, without URI or template text. */
  resourceTemplateRefusals?: ResourceTemplateRefusalCode[];
  /** `per_caller` is non-error: caller-bound auth has no admitted caller to check. */
  state: ConnectorStatusState;
  /** When state === "auth_required", the URL the operator should open. */
  authorizationUrl?: string;
  /**
   * Set by a non-forced `startAuth` that handed back a still-recent pending
   * authorization URL instead of starting a new flow. Absent otherwise.
   */
  authorizationReused?: boolean;
  /** The client registration mechanism actually selected for this grant. */
  registrationPath?: "cimd" | "dcr" | "static";
  /**
   * The downstream account this owner's OAuth grant is bound to, as a verified
   * sign-in reported it, for an `api()` OAuth connector that checks accounts
   * (`oauth.account`). Kept only when connecta wrote the status.
   */
  account?: string;
  /**
   * From `startAuth()`, the message reaches the agent. From `status()`, it is
   * never logged, and `Registry.statusFor` keeps it only when connecta wrote
   * it: a custom connector's `status()` contributes its state alone, since
   * its text can quote a downstream (INV-6). Connecta's connectors describe a
   * failed status from its typed record.
   */
  message?: string;
  /**
   * Drift observed the last time this connector served a catalog refresh *in
   * this runtime*. Absent until one has happened — status reports what a
   * refresh saw, and never asks a downstream a question of its own. The
   * observation is not persisted the way the catalog is, so absence means this
   * isolate or process has seen nothing, not that nothing drifted.
   */
  /**
   * The last agent-facing catalog read in this runtime. This payload-free
   * observation is not persisted and operator reads do not replace it.
   */
  catalogAccess?: CatalogAccessObservation;
}

/** A downstream skill's verbatim frontmatter and complete file manifest. */
export interface ConnectorSkill {
  uri: string;
  frontmatter: Record<string, unknown>;
  resources: "dynamic" | Array<{ uri: string; digest: string; size: number }>;
}

/** Resource bytes before the agent boundary, with exactly one encoding. */
export type ConnectorSkillResourceContents = {
  uri: string;
  mimeType?: string;
} & ({ text: string; blob?: never } | { blob: string; text?: never });

/** The whole plugin contract — the one open seam. */
/** A complete cached catalog and the times it was fetched and expires, in epoch milliseconds. */
export interface ConnectorCatalogPeek {
  tools: ToolDef[];
  fetchedAt: number;
  expiresAt: number;
}

/**
 * Which account of one product a connector reaches. Display metadata only: it
 * groups connectors in discovery and names the account. It grants nothing.
 */
export interface ConnectorAccount {
  /** The product, such as `"Gmail"`. Connectors that share it exactly are its accounts. */
  product: string;
  /** The account's short name, such as `"Work"`, unique within its product whatever its case. */
  label: string;
  /** Optional display address, such as `"alice@example.com"`. It is the deployment's statement, not proof of the account a grant is bound to. Every caller who sees the connector sees it. */
  address?: string;
}

export interface Connector {
  /** Serve only read-classified tools on every endpoint. Defaults to false. */
  readOnly?: boolean;
  id: string;
  /**
   * Opt in to the admitted person's inbound credential of this `kind`, as
   * `ctx.forwardedCredential`. Without it no context carries one. Agents
   * never have one. `remoteMcp()` sets this from `auth: { type: "caller" }`;
   * `api()` uses its own `forwardCaller` and never exposes the token.
   */
  forwardCaller?: { readonly kind: string };
  /**
   * Who owns this connector's downstream authentication. `shared` keeps one
   * deployment-wide grant. `personal` isolates storage and credentials by the
   * authenticated human principal. Defaults to `shared`.
   */
  authScope?: "shared" | "personal";
  /**
   * Who may see this connector, in the reference forms pool `members` use: a
   * bare principal id, `{ namespace, id }`, or `"agent:<name>"`. It narrows
   * every endpoint that serves the connector, plain `/mcp` for maintainers
   * included; it never widens a pool. Omit it to keep the connector visible
   * to everyone its endpoints admit. Agents see it only when listed, and never
   * on a personal connector. Resolved and validated by `createConnecta`.
   */
  members?: ReadonlyArray<string | Readonly<IdentityReference>>;
  /** Human-readable display name; the stable `id` remains the tool-address prefix. */
  title?: string;
  /** The account of a product this connector reaches; see {@link ConnectorAccount}. Validated by `createConnecta`. */
  account?: ConnectorAccount;
  /** How call_tool wraps results. "mcp" passes the content array through; anything else is JSON-wrapped. */
  kind?: "mcp" | "api";
  description?: string;
  /**
   * Max inline result size (bytes) for this connector's tools before
   * call_tool truncates and stashes the full text for connecta.result
   * paging. Overrides `ConnectaConfig.calls.maxResultBytes`;
   * omit to inherit it (which itself defaults to 24_000). Must be a whole
   * number of bytes >= 1; anything else refuses to construct.
   */
  maxResultBytes?: number;
  /**
   * Optional per-runtime admission policy for downstream tool calls and resource reads. It covers
   * call_tool, call_destructive_tool, and every execute_code host call, but
   * not catalog/status/auth operations.
   */
  callAdmission?: ConnectorCallAdmissionPolicy;
  /**
   * Optional agent-facing usage guide for this connector. A string preserves
   * the original markdown-only contract. The structured form can add a short
   * discovery summary and require review when even a complete compact schema
   * cannot describe correct use (for example a generic API wrapper or a
   * cross-operation sequencing rule).
   *
   * Served as `skill://connecta/connectors/<slug>/SKILL.md`, with generated
   * frontmatter, a read-only policy notice when configured, and the guide body. `connector:<id>` is a
   * one-release lookup alias. The guide remains deployment-owned configuration;
   * no runtime registration or shared mutable copy exists.
   */
  usageGuide?: string | ConnectorUsageGuide;
  /**
   * Opted-in downstream Skills transport. The registry validates advertised
   * URIs and manifest bounds before exposing these bytes to an agent. The host
   * verifies preserved digests against the returned bytes. Neither
   * operation registers tools or retains a catalog across requests.
   */
  downstreamSkills?: {
    list(ctx: ConnectorContext): Promise<ConnectorSkill[]>;
    read(uri: string, ctx: ConnectorContext): Promise<ConnectorSkillResourceContents[]>;
  };
  /** Optional human-managed credential slot rendered in the connection in the operator UI. */
  credential?: ConnectorCredentialConfig;
  /** Optional server-side check used by the connection's Test action in the operator UI. */
  testCredential?(value: string, ctx: ConnectorContext): Promise<CredentialTestResult>;
  /** Optional multi-field credential check used by the connection's Test action in the operator UI. */
  testCredentials?(values: ConnectorCredentialValues, ctx: ConnectorContext): Promise<CredentialTestResult>;
  /**
   * Statically-known tool defs, exposed by in-code connectors (`api()`) for
   * startup convention checks. Remote connectors omit this — their tools are
   * fetched lazily over the network and are not known at construction time.
   */
  staticTools?: ToolDef[];
  /**
   * Optional: the newest complete catalog this context could be served, fresh
   * or stale, read from storage alone. No transport, no authorization and no
   * writes. Discovery lists its result and marks it; call resolution never
   * reads it. `remoteMcp()` implements it. A custom connector omits it and
   * discovery falls back to the catalog core retains for an authenticated owner.
   * A wrapper that replaces `listTools` must replace or remove this as well, or
   * discovery lists what the wrapper would have changed.
   */
  peekCatalog?(ctx: ConnectorContext): Promise<ConnectorCatalogPeek | undefined>;
  /**
   * Optional: what this connector is, for `Connecta.describeConfig()` and the
   * operator surfaces built on it — where it points, how it authenticates,
   * and its static tools. Never a probe and never a secret: header names but
   * no values, a credential slot's labels but never its contents, an
   * endpoint's origin and path but no query or userinfo. `remoteMcp()`,
   * `api()` and the maintained providers implement
   * it; a custom connector without it is described as `{ source: { kind:
   * "custom" } }`. Core copies only the fields named in
   * `ConnectorDescription`, so anything else returned is dropped.
   */
  describe?(): ConnectorDescription;
  listTools(ctx: ConnectorContext): Promise<ToolDef[]>;
  callTool(
    name: string,
    args: unknown,
    ctx: ConnectorContext,
    options?: {
      /** A fresh deep copy of the catalog definition for this dispatch. */
      definition?: ToolDef;
      /** Verified direct-call continuation, never populated by a program. */
      input?: { requestState?: string; inputResponses: Record<string, unknown> } | undefined;
    },
  ): Promise<unknown>;
  /**
   * Optional read-only downstream resource operation. The URI is an opaque
   * argument to this configured connector, never a destination to fetch.
   * Return the MCP-shaped `{ contents }` result. Programs require a grant to
   * the whole connector; an exact-tool grant does not authorize resources.
   */
  readResource?(uri: string, ctx: ConnectorContext): Promise<unknown>;
  /**
   * Optional best-effort teardown for resources retained under
   * `ctx.requestScope`. The core calls this at most once when a probe or
   * execute_code scope ends, and never uses that scope again. Teardown gets a
   * small, fixed best-effort completion window; a missing, rejected, or
   * never-settling hook cannot change or hold open the operation's result
   * beyond that bound.
   *
   * Per-request `/mcp` scopes are not closed through this hook: their
   * request-local reuse remains in force until the request boundary.
   */
  closeScope?(ctx: ConnectorContext): Promise<void>;
  /** Optional connector-level health/auth status for the operator UI. */
  status?(ctx: ConnectorContext): Promise<ConnectorStatus>;
  /**
   * Optional: start (or with force, restart from scratch) a downstream OAuth
   * flow (called by authorize_connector). Present only on connectors that use
   * downstream OAuth. Returns the resulting status — "auth_required" with an
   * authorizationUrl when there is a URL to open, "ok" when already authorized.
   */
  startAuth?(ctx: ConnectorContext, opts?: { force?: boolean }): Promise<ConnectorStatus>;
  /**
   * Optional: remove every stored downstream OAuth credential and pending flow
   * without immediately starting a replacement flow. Present only on
   * connectors whose authorization can be managed by the operator UI.
   */
  disconnectAuth?(ctx: ConnectorContext): Promise<void>;
  /**
   * Verify the OAuth `state` returned to /oauth/callback/<id> against the value
   * this connector generated when it started the flow. Required whenever
   * `finishAuth` is present: the callback rejects before `finishAuth` when this
   * hook is absent, throws, or returns false — otherwise anyone holding the
   * pending URL could complete consent with their own account.
   */
  verifyState?(state: string | null, ctx: ConnectorContext): Promise<boolean>;
  /** Validate provider callback parameters after state verification and before issuer validation, including errors. */
  verifyCallbackParameters?(params: URLSearchParams, ctx: ConnectorContext): Promise<boolean>;
  /** Validate a callback issuer against its verified consent, including error responses. */
  verifyCallbackIssuer?(issuer: string | null, ctx: ConnectorContext): Promise<boolean>;
  /**
   * Atomically terminate the consent verified in this context, discarding its
   * verifier. Required to accept error callbacks; must share finishAuth's
   * single-use claim so concurrent error and code callbacks have one winner.
   */
  consumeAuthError?(ctx: ConnectorContext): Promise<void>;
  /**
   * Optional: complete a downstream OAuth flow (called by
   * /oauth/callback/<id>). Declare only when the connector can exchange a code.
   * `callbackParams` preserves the authorization server's RFC 9207 `iss` response parameter for validation. Built-in
   * OAuth adapters require a nonempty `state` in this parameter, including
   * programmatic calls and `api()` flows with PKCE disabled. Missing state
   * is refused before any downstream request.
   */
  finishAuth?(code: string, ctx: ConnectorContext, callbackParams: URLSearchParams): Promise<void>;
}

/** An endpoint as `describeConfig()` shows it: never a query, fragment, or userinfo. */
export interface DescribedEndpoint {
  origin: string;
  path: string;
}

/** A connector's downstream authentication, without a single secret. */
export interface ConnectorAuthDescription {
  /** `none` when the connector authenticates nothing itself. */
  mode: "none" | "headers" | "credential" | "oauth" | "request" | "caller";
  /** The inbound credential kind a `caller` connector forwards. */
  callerKind?: string;
  /** Names of deployment-owned static headers; their values never appear. */
  headerNames?: string[];
  /** Header a stored credential rides. */
  header?: string;
  /** Framing placed before a stored credential; null sends it verbatim. */
  scheme?: string | null;
  /** Requested OAuth scopes. */
  scope?: string;
  /** Public CIMD client metadata document. */
  clientMetadataUrl?: string;
  /** A declared authorization endpoint (`api()` OAuth). */
  authorizationEndpoint?: DescribedEndpoint;
  /** A declared token endpoint (`api()` OAuth). */
  tokenEndpoint?: DescribedEndpoint;
  /** Origins `ctx.oauth.fetch` sends the access token to. */
  apiOrigins?: string[];
  /** Token-endpoint client authentication method. */
  tokenEndpointAuthMethod?: string;
  /** Whether the client authenticates with a secret; the secret never appears. */
  confidentialClient?: boolean;
  /** Whether PKCE is used. */
  pkce?: boolean;
  /** Names of extra authorization-request parameters; values never appear. */
  authorizationParamNames?: string[];
  /** Names of extra token-request headers; values never appear. */
  tokenRequestHeaderNames?: string[];
}

/** One statically known tool, with the classification core will apply. */
export interface ConnectorToolDescription {
  name: string;
  description?: string;
  annotations?: ToolAnnotations;
  inputSchema?: JsonSchema;
  outputSchema?: JsonSchema;
  /** Present on registry descriptions after overrides and annotations (INV-1). */
  classification?: "read" | "write";
}

/** What `Connector.describe()` reports. Every field is optional but `source`. */
export interface ConnectorDescription {
  /** Construction-time presence for described fields, keyed by relative dot path. Never option values. */
  optionSources?: Readonly<Record<string, "default" | "config">>;
  source: {
    kind: "remote-mcp" | "api" | "custom";
    /** The maintained provider or built-in module that built the connector. */
    provider?: string;
  };
  endpoint?: DescribedEndpoint;
  auth?: ConnectorAuthDescription;
  transport?: {
    versionNegotiation?: "auto" | "legacy";
    redirects?: "none" | "same-origin";
    requireHttps?: boolean;
  };
  /** Static tools; omitted for a catalog that loads from the network. */
  tools?: ConnectorToolDescription[];
}

export interface ConnectorUsageGuide {
  /** Markdown served by `skills`, with a policy notice when the connector is read-only. */
  content: string;
  /**
   * Discovery hint describing the conventions the guide covers. Whitespace is
   * normalized, and a value over 120 characters throws at construction. When
   * omitted, Connecta derives a bounded summary from the first body paragraph.
   */
  summary?: string;
  /**
   * Require review before every operation on this connector. Reserve this for
   * cases whose correct arguments or sequence cannot be expressed by the
   * downstream tool schema; mutations and truncated schemas are required
   * automatically and do not need this flag.
   */
  required?: boolean;
}

/** Result of one sandboxed code execution. */
export interface ExecuteResult {
  result: unknown;
  error?: string;
  /** Host-owned sandbox facts. Never derive these from guest result values or logs. */
  failure?: {
    name: string;
    /** An uncaught typed host rejection, retained by guest Error identity. */
    call?: CallErrorDetails;
    line?: number;
    timeout?: { elapsedMs: number; deadlineMs: number };
  };
  logs?: string[];
}

/** A named group of host functions exposed to sandboxed code as a global. */
export interface ExecutorProvider {
  name: string;
  fns: Record<string, (...args: unknown[]) => Promise<unknown>>;
  /**
   * Optional trusted sandbox-side setup run after provider globals exist.
   * Connecta uses this for the immutable namespace and emission acknowledgements. This is host-authored code, never
   * model input. See documentation/code-mode.md#what-an-executor-must-implement.
   */
  prelude?: string;
}

/**
 * Runs model-written JavaScript in a sandbox where the ONLY capabilities are
 * the provider functions — no network, filesystem, env, or timers. Structurally
 * compatible with the upstream `DynamicWorkerExecutor` result/provider seam;
 * Workers must use `workerExecutor()` from "@zackbart/connecta/worker" so each
 * run owns and releases its Worker Loader and RPC handles. Direct upstream
 * construction is rejected by `createConnecta()`.
 * `quickJsExecutor()` from "@zackbart/connecta/quickjs" is the Node implementation.
 * Custom implementations must explicitly opt in with
 * `customExecutor(executor, { lifecycle: "self-managed" })` from the root entry.
 * NEVER back this with an unsandboxed eval — the code is untrusted.
 */
export interface Executor {
  /**
   * What `/health` and `connecta doctor` call this sandbox. Optional, and
   * sanitized and bounded before it is reported. A class-shaped executor gets
   * its constructor name for free, but that is runtime metadata a bundler may
   * rewrite; set this to say the same thing minification-proof.
   */
  readonly name?: string;
  /**
   * The run's wall-clock deadline, in whole milliseconds, when this sandbox has
   * one: time from `execute()` to its own timeout result. Connecta ends a
   * program's reads just before it, so a slow read becomes a catchable
   * `timeout` rather than the whole run's failure. Omit it if the sandbox
   * has no fixed deadline. See documentation/code-mode.md#cancellation-and-limits.
   */
  readonly deadlineMs?: number;
  /**
   * The largest stored result, in UTF-8 bytes, that one program may read whole
   * with `connecta.result(id, { all: true })` and still have budget left to use
   * it. Default 1.5 MiB. Set it lower when a tighter CPU or memory limit would
   * end the run first.
   */
  readonly maxReadBytes?: number;
  execute(code: string, providers: ExecutorProvider[]): Promise<ExecuteResult>;
  /** Release runtime resources. Node's built-in pool implements this. */
  close?(): void | Promise<void>;
}

/** Payload-free, monotonically increasing admission observations. */
export interface AdmissionSnapshot {
  concurrency: number;
  maxQueueSize: number;
  queueTimeoutMs: number;
  retryAfterMs: number;
  /** Hard admitted-request lifetime, present only on the /mcp pool. */
  maxDurationMs?: number;
  active: number;
  queued: number;
  closed: boolean;
  totals: {
    admitted: number;
    queued: number;
    rejected: number;
    cancelled: number;
    closed: number;
  };
  queueWaitMs: {
    count: number;
    total: number;
    max: number;
  };
}

/**
 * Optional admission capability used by bounded executors. The acquired lease
 * carries execution so an already-admitted caller cannot accidentally acquire
 * a second slot and deadlock a pool of one. `wait: false` must refuse with
 * executor_overloaded immediately when no slot is free; never queue it.
 */
export interface AdmittingExecutor extends Executor {
  acquire(options?: { signal?: AbortSignal; wait?: boolean }): Promise<ExecutorLease>;
  /** Payload-free health/metrics view when the executor exposes one. */
  admissionSnapshot?(): AdmissionSnapshot;
}

export interface ExecutorLease {
  /** Time spent waiting before this lease was granted, when observed. */
  readonly waitMs?: number;
  execute(code: string, providers: ExecutorProvider[]): Promise<ExecuteResult>;
  /** Idempotent. Call from finally even when provider construction fails. */
  release(): void;
}

/** Result of an inbound-auth check. */
export type AuthResult =
  | {
      ok: true;
      userId?: string;
      subjectId?: string;
      /** Browser session cookies refreshed by an interactive provider. */
      sessionCookies?: readonly string[];
      /** Human owner represented by a non-interactive access credential. */
      principal?: IdentityReference;
      /**
       * Declared agent name. Only built-in agent credential adapters may
       * set it; a result from any other provider that carries it is refused.
       */
      agent?: string;
      /**
       * The credential this provider verified for a person, for connectors
       * that forward the caller (`forwardCaller`). Attach it only after
       * verifying it. Core keeps it beside the admitted identity for this
       * request alone and never logs, stores or describes it; it is ignored on
       * a result without a person and on an invalid shape.
       */
      forwardable?: ForwardableCredential;
    }
  | {
      ok: false;
      response: Response;
    };

/** Stable identity inside one configured authentication directory. */
export interface IdentityReference {
  namespace: string;
  id: string;
}

/** Identity data passed to config-owned access resolvers. */
export interface AuthenticatedIdentity {
  actor: {
    kind: string;
    id?: string;
    namespace?: string;
  };
  /** Any stable admitted caller, including service identities and tokens. */
  subject?: IdentityReference;
  /** Human owner of personal connector authentication. */
  principal?: IdentityReference;
  /**
   * Name of the code-declared agent this caller is, from `agents`. Set only
   * when a built-in agent adapter admitted a credential bound to
   * a currently declared agent; an agent never has a `principal`.
   */
  agent?: string;
  interactive: boolean;
}

/** Public browser-auth configuration exposed to connecta's status UI. */
export type UiAuthConfig =
  | {
      kind: "cloudflare-access";
    }
  | {
      kind: "clerk";
      publishableKey: string;
      /**
       * Origin the operator shell fetches its browser sign-in loader from.
       * **Must be an absolute `https:` URL** — the value lands in a `<script
       * src>`, so the gate is stricter than the branding href gate: no `http:`,
       * no loopback exemption, and no root-relative form (a relative path is
       * rejected, not resolved). The shipped `clerkAuth` adapter derives this
       * from the publishable key and Clerk's Frontend API is always https, so
       * nothing legitimate needs a carve-out. A value that fails the gate
       * reaches neither the loader tag nor the page's inline auth config:
       * operator pages render without it and report that Clerk could not load,
       * and `createConnecta` names the drop in a startup warning.
       */
      frontendApiUrl: string;
      /**
       * Hosted Account Portal sign-in address, handed to `Clerk.load`. **Must
       * be an absolute `https:` URL** — the same gate `frontendApiUrl` passes,
       * because this value is where Clerk *navigates* the operator's browser.
       * An Account Portal address is always https, so the stricter gate costs
       * nothing real: a value that fails it (a `javascript:`/`data:` payload,
       * a cleartext `http:` address, a relative path) reaches no part of the
       * page, the shell signs in through Clerk's default instead, and
       * `createConnecta` names the drop in a startup warning.
       */
      signInUrl?: string;
      /** Hosted Account Portal sign-up address. Gated exactly like `signInUrl`. */
      signUpUrl?: string;
    };

/**
 * Runtime identity context an inbound-auth provider may consume. The shape is
 * deliberately structural: core stays Web-API-only while a Worker can pass
 * Cloudflare's authenticated `ctx.access` object through unchanged.
 */
export interface InboundAuthRuntimeContext {
  readonly access?: {
    readonly aud: string;
    getIdentity(): Promise<Record<string, unknown> | undefined>;
  };
}

/**
 * Optional labels and marks used by the browser UI and OAuth result pages.
 * Every deployment-identifying string and image is configurable here — nothing
 * about the operator is baked into the package.
 */
export interface ConnectaBranding {
  /** Product label. Defaults to "Connecta". */
  productName?: string;
  /** Optional link for the product label. */
  productUrl?: string;
  /** Organization or owner shown beside the product label. */
  ownerName?: string;
  /** Optional link for the organization or owner label. */
  ownerUrl?: string;
  /** Operator-page introduction and meta description. */
  description?: string;
  /**
   * Browser tab title and page meta name. Defaults to
   * `"<productName> · <ownerName>"`, or just `productName` when no owner is set.
   */
  pageTitle?: string;
  /**
   * Replace the default monochrome "C" mark. `svg` is served at
   * `/favicon.svg`, `ico` at `/favicon.ico`; omit either to keep the default
   * for that format. Use `href` instead to point the page at an icon you host
   * elsewhere (it replaces the `/favicon.svg` link in the page head; the
   * `/favicon.*` routes still serve whatever `svg`/`ico` provide). `href` must
   * be an absolute `http(s)` URL or a root-relative path; anything else falls
   * back to the default mark. With `svg` set, the top bar shows it beside the
   * name; the drawn mark shows only when no branding is set.
   */
  favicon?: {
    svg?: string;
    ico?: Uint8Array;
    href?: string;
  };
  /**
   * `theme-color` meta value. Unset, pages follow the page background:
   * `#f6f4ef` in light and `#12110f` in dark.
   */
  themeColor?: string;
  /**
   * Operator-page appearance. Every field is optional, and a rejected value
   * takes its default rather than failing the page, so `createConnecta` warns
   * at startup about anything it dropped.
   *
   * Five knobs, not a palette. Surfaces, borders, muted text, and the status
   * colors all derive from these, so a deployment sets an accent and gets a
   * readable page instead of thirty chances to break one.
   */
  theme?: ConnectaTheme;
}

/**
 * The operator UI's themeable tokens. These land in a `:root` block on the
 * page, so each is gated by a narrow syntactic check: an unvalidated value
 * here would let deployment config write arbitrary CSS.
 */
export interface ConnectaTheme {
  /**
   * The brand color: links, focus rings, primary actions, the active nav item.
   * Hex only (`#rgb`, `#rrggbb`, or `#rrggbbaa`). Defaults to `#4c44e0`
   * (`#8c86ff` in dark). Text on it and accent text in dark derive from it.
   */
  accent?: string;
  /**
   * Corner rounding for cards, inputs, and buttons. A CSS length (`10px`,
   * `0.5rem`) or a bare number read as pixels. `0` restores square corners.
   * Defaults to `14px`.
   */
  radius?: string | number;
  /**
   * Body font stack. A plain CSS font-family list: names in any script,
   * bare or quoted, using letters, digits, spaces, `.`, `_` and `-`.
   * Defaults to Hanken Grotesk, served with the operator UI, then a system
   * stack.
   */
  fontFamily?: string;
  /**
   * Monospace font stack for addresses, ids, and the endpoint URL. Defaults
   * to JetBrains Mono, served with the operator UI, then a system stack.
   */
  monoFamily?: string;
  /**
   * `"system"` (the default) follows the operator's OS setting; `"light"` and
   * `"dark"` pin the page to one palette.
   */
  colorScheme?: "system" | "light" | "dark";
}

/** An inbound authentication provider (machine token or interactive identity). */
export interface InboundAuth {
  kind: string;
  /** This provider may admit a human identity to operator mutation routes. */
  interactiveOperator?: true;
  /**
   * This provider checks credentials against the deployment's own URL and was
   * given none, so construction refuses a configuration without `publicUrl`.
   */
  requiresPublicUrl?: true;
  /**
   * Exact origins of other apps whose signed-in people may manage their own
   * personal connections here. `authorize` must accept those apps' sessions
   * only on the connection routes.
   */
  appOrigins?: readonly string[];
  /**
   * Those of `appOrigins` where a maintainer may also manage the deployment's
   * shared connections. A session from any other app origin reaches personal
   * connections only. Every entry must also be in this provider's `appOrigins`.
   */
  sharedAppOrigins?: readonly string[];
  /**
   * Recognize credential syntax or trusted runtime context, without verifying
   * it or doing I/O. The first recognizing provider owns the verdict, including
   * refusals. Human routes reject recognized machine credentials without
   * consulting storage or another identity. A throw fails closed.
   * Explicit Authorization headers are normalized and exclude cookies and
   * Access context. Without recognition, the first eligible provider owns
   * that header's verdict; a refusal never falls back to another provider.
   */
  recognizesCredential?(request: Request, runtimeContext?: InboundAuthRuntimeContext): boolean;
  /**
   * Stable, non-secret namespace of the identity directory behind
   * `activityActorLabel`. Stored with new activity actors so two providers with
   * the same `kind` never receive each other's ids. Legacy actors without a
   * namespace are resolved only when exactly one directory is unambiguous.
   * Must be 1–256 printable, non-space ASCII characters; invalid values are
   * treated as an unknown directory and are not persisted.
   */
  activityActorNamespace?: string;
  /**
   * Best-effort friendly label for a stable activity actor id. Called only
   * while serving an authorized activity read, never during tool admission or
   * event writes. The result is display-only and cannot grant access.
   * Stop request-owned work when signal aborts (reader left or label budget expired).
   */
  activityActorLabel?(subjectId: string, signal?: AbortSignal): string | undefined | Promise<string | undefined>;
  /**
   * Optional browser sign-in configuration. When present, operator pages use
   * the provider's interactive sign-in flow.
   */
  uiAuth?: UiAuthConfig;
  /** Serve/short-circuit .well-known + OPTIONS. Return null when not handled. */
  handleMetadata?(request: Request, baseUrl: string): Response | null | Promise<Response | null>;
  /** 401 challenge, selected only when this provider serves the resource metadata. */
  challenge?(request: Request, baseUrl: string): string;
  /** Attempt to authorize a request. */
  authorize(
    request: Request,
    baseUrl: string,
    runtimeContext?: InboundAuthRuntimeContext,
  ): AuthResult | Promise<AuthResult>;
}
