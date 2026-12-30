import { isExactOrigin } from "./exact-origin.js";
import { isRecord } from "./json-record.js";
import type { ClassificationOverride } from "./tool-safety.js";
import { registerAgentDescriptions } from "./agent-description.js";

import type { CredentialVault } from "./credential-contract.js";
import { offersReferences } from "./credential-reads.js";
import { assertSecretSources, secretSourceProblem, type SecretSource } from "./secret-source.js";
import { CONFIG_DEFAULTS as D } from "./config-defaults.js";
import {
  array,
  ConfigError,
  object,
  opaque,
  record,
  required,
  seconds,
  readPlain,
  text,
  whole,
  type ConfigInput,
  type ConfigOutput,
} from "./config-schema.js";
import { agentConfig } from "./agent-config.js";
import { vercelAgentAuth } from "./auth/vercel-agent.js";
import type { MemberRef } from "./membership.js";
import { assertExecutor } from "./executor-contract.js";
import type { AccessTokensModule, ActivityModule, OperatorSurface } from "./module-contracts.js";
import { memoryStorage } from "./storage/memory.js";
import { skillSourceDefinition } from "./skill-source-seam.js";
import type { SkillSource } from "./skill-sources.js";
import { configuredAppOrigins, isAppOrigin } from "./app-origin.js";
import type { Connector, Executor, InboundAuth, KVStorage, Logger } from "./types.js";
import { CONNECTA_VERSION } from "./version.js";
import { quotedForLogLine } from "./tool-name.js";
import { isWorkspaceAddress } from "./workspace-address.js";
import { classifyHost } from "./url-safety.js";

const STORAGE_METHODS = ["get", "set", "delete", "list", "compareAndSet"] as const;

const hasMethods = (value: unknown, methods: readonly string[]): boolean =>
  isRecord(value) && methods.every((method) => typeof value[method] === "function");

function httpUrl(value: unknown, path: string): void {
  let url: URL | undefined;
  try {
    url = typeof value === "string" ? new URL(value) : undefined;
  } catch {
    url = undefined;
  }
  if (!url || (url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password) {
    throw new ConfigError(`${path} must be an absolute http(s) URL without credentials.`);
  }
}

function normalizeAuth(auth: readonly InboundAuth[]): readonly InboundAuth[] {
  const rank = (provider: InboundAuth) => (provider.kind === "access_token" ? 0 : 1);
  return Object.freeze([...auth].sort((a, b) => rank(a) - rank(b)));
}

const LOG_PREFIX = "[connecta]";

function prefixed(args: unknown[]): unknown[] {
  return typeof args[0] === "string" && args[0].startsWith(LOG_PREFIX) ? args : [LOG_PREFIX, ...args];
}

function resolveLogger(logger: Logger | "silent" | undefined): Logger {
  if (logger === "silent") {
    return { debug() {}, info() {}, warn() {}, error() {} };
  }
  return (
    logger ?? {
      debug: (...a) => console.debug(...prefixed(a)),
      info: (...a) => console.info(...prefixed(a)),
      warn: (...a) => console.warn(...prefixed(a)),
      error: (...a) => console.error(...prefixed(a)),
    }
  );
}

const discovery = {
  /**
   * Maximum connector catalogs/status probes fetched at once by discovery
   * operations. Default 4.
   */
  concurrency: whole({ min: 1, default: D.discovery.concurrency }),
  /** Fallback tool-list TTL when the downstream omits ttlMs. Default 300 seconds. */
  catalogTtlSeconds: seconds({ default: D.discovery.catalogTtlSeconds }),
  /** Floor for positive downstream hints. Zero hints are governed by catalogZeroTtlSeconds. Default 0. */
  catalogMinTtlSeconds: seconds({ default: D.discovery.catalogMinTtlSeconds }),
  /**
   * Replaces a remote MCP tools/list hint of exactly `ttlMs: 0`, then bounded
   * like a positive hint, so the effective TTL is
   * min(max(this, catalogMinTtlSeconds), catalogMaxTtlSeconds). Read programs
   * see a reclassification to write within that effective TTL, extended by the
   * five-minute stale fallback when a relisting fails transiently. Resource
   * inventories are never floored. Default 0: a zero hint disables reuse.
   */
  catalogZeroTtlSeconds: seconds({ default: D.discovery.catalogZeroTtlSeconds }),
  /** Ceiling for downstream hints and the fallback, capped by the SDK at 24h. Default 86400. */
  catalogMaxTtlSeconds: seconds({ default: D.discovery.catalogMaxTtlSeconds }),
  /**
   * Deadline (ms) for each downstream probe/catalog call fanned out by
   * `search_tools` and by `connecta.search`/`connecta.describe` inside
   * `execute_code`. Defaults to 30_000. An unscoped search caps each probe at
   * 5_000 and its whole fan-out at 9_000, and skips a connector whose
   * discovery recently timed out for up to 60 seconds. A timed-out connector
   * degrades independently; this does not apply to tool calls. Catalog walks receive the
   * same cancellation signal, which aborts an in-flight page where supported and
   * prevents another from starting.
   */
  probeTimeoutMs: whole({ min: 1, default: D.discovery.probeTimeoutMs }),
};

const calls = {
  /**
   * Deadline (ms) for `call_tool`/`call_destructive_tool` calls that pass no
   * `timeoutMs`. An explicit per-call value wins. Unset by default, when those
   * calls fall back to `execute.hostCallTimeoutMs`. `execute.watchdogMs` caps
   * every one of them.
   *
   * Each call makes one attempt. `connecta.call` inside `execute_code` uses
   * it too, ahead of `execute.hostCallTimeoutMs`; `connecta.result`,
   * `connecta.skill` and `connecta.read` do not.
   */
  defaultTimeoutMs: whole({ min: 1 }),
  /**
   * Max inline result size (bytes) before truncation and `connecta.result` paging.
   * A positive whole number; default 24_000. Connectors may override it
   * individually.
   */
  maxResultBytes: whole({ min: 1, default: D.calls.maxResultBytes }),
};

const results = {
  /**
   * Stored bytes, including the paging envelope. Default 8 MiB. Zero disables
   * stashing. A remote MCP tool answer is bounded to the larger of this and
   * 8 MiB on the wire.
   */
  maxStashBytes: whole({ min: 0, default: D.results.maxStashBytes }),
  /** Stored or in-flight entries. Default 64. Zero disables stashing. */
  maxStashEntries: whole({ min: 0, default: D.results.maxStashEntries }),
  /**
   * `true` lists `download_result`, which gives a caller a five-minute link to
   * one of their own stored results at `/download/<token>`. The link needs no
   * sign-in, so whoever holds it can read that result, almost all of it more
   * than once, until one download completes. Requires `publicUrl` on https, or
   * http on a loopback host. Default false.
   */
  downloads: opaque<boolean, boolean>({
    check: assertFlag,
    resolve: (value) => value ?? D.results.downloads,
  }),
};

const execute = {
  /**
   * Aggregate serialized bytes `connecta.emit` accepts per run. Default
   * 4_000_000 — a transport bound, not a context bound: emitted image/audio
   * blocks reach the model as media, not base64 text.
   */
  maxEmittedBytes: whole({ min: 1, default: D.execute.maxEmittedBytes }),
  /** Content blocks `connecta.emit` accepts per run. Default 32. */
  maxEmittedBlocks: whole({ min: 1, default: D.execute.maxEmittedBlocks }),
  /** Host calls one program may make. Default 20. */
  maxHostCalls: whole({ min: 1, default: D.execute.maxHostCalls }),
  /**
   * Deadline for a program's `connecta.result`, `connecta.skill` and
   * `connecta.read`, in milliseconds. Default 15_000. Discovery uses
   * `discovery.probeTimeoutMs`. `connecta.call` and the direct call tools use it only when
   * `calls.defaultTimeoutMs` is unset, and an explicit per-call `timeoutMs`
   * wins, up to `execute.watchdogMs`. Raise it for providers whose legitimate
   * calls run longer, such as analytics queries.
   */
  hostCallTimeoutMs: whole({ min: 1, default: D.execute.hostCallTimeoutMs }),
  /**
   * Ceiling on one `execute_code` or direct call response, in milliseconds,
   * counted from the request's arrival and enforced outside the sandbox.
   * Default 55_000: MCP clients commonly abandon a request at 60_000, and only
   * a response sent before that reaches the agent as a typed result. It sits
   * above both executors' own deadlines (QuickJS 30_000, the Dynamic Worker
   * 50_000), so a run ends here only if its executor never settled, or if
   * queueing spent its time. An explicit `timeoutMs` above it is cut to it. Raise it,
   * and any executor deadline with it, only for clients whose own limit is raised.
   */
  watchdogMs: whole({ min: 1, default: D.execute.watchdogMs }),
  /**
   * Writes one program may send on a writable endpoint, on top of the host-call
   * budget every call already spends. Default 10.
   */
  maxWrites: whole({ min: 1, default: D.execute.maxWrites }),
  /**
   * Serialized characters a program may return, shared with emitted text,
   * before Connecta stashes the return and answers with a paging notice.
   * Default 24_000 (~6k tokens). Raise it when agents need large results whole
   * and the model's context can afford them: each paging round trip costs a
   * model step. From 4_000 to 1_000_000.
   */
  maxResultChars: whole({ min: 4_000, max: 1_000_000, default: D.execute.maxResultChars }),
  /**
   * `false` stops listing `execute_read_code` on writable meta endpoints. A
   * read program runs unprompted on hosts that auto-approve reads, so a deployment
   * that wants a person to see every program can turn it off. Default true.
   */
  readRoute: opaque<boolean, boolean>({
    check: assertFlag,
    resolve: (value) => value ?? D.execute.readRoute,
  }),
};

function admissionPool(defaults: {
  concurrency: number;
  maxQueueSize: number;
  queueTimeoutMs: number;
  retryAfterMs: number;
}) {
  return {
    /** Simultaneous work admitted to this pool. */
    concurrency: whole({ min: 1, default: defaults.concurrency }),
    /** Callers allowed to wait behind active work. Set zero to fail fast. */
    maxQueueSize: whole({ min: 0, default: defaults.maxQueueSize }),
    /** Maximum queue wait in milliseconds. */
    queueTimeoutMs: whole({ min: 1, default: defaults.queueTimeoutMs }),
    /** Retry hint returned with overload failures, in milliseconds. */
    retryAfterMs: whole({ min: 0, default: defaults.retryAfterMs }),
  };
}

const codeAdmission = admissionPool(D.admission.code);

const requestAdmission = {
  ...admissionPool(D.admission.requests),
  /** Authenticated MCP body limit in bytes, checked while reading. Default 4 MiB. */
  maxBodyBytes: whole({ min: 1, default: D.admission.requests.maxBodyBytes }),
  /** Hard lifetime of an admitted /mcp request. Default 300,000 ms. */
  maxDurationMs: whole({
    min: 1,
    max: 2_147_483_647,
    unit: "milliseconds",
    default: D.admission.requests.maxDurationMs,
  }),
};

const admission = {
  /**
   * The `/mcp` request boundary. Defaults to 16 active, 32 queued, and a
   * 5-second maximum wait.
   */
  requests: object(requestAdmission),
  /**
   * Fallback pool for an `executor` that does not implement its own `acquire`.
   * Defaults to 2 active, 8 queued, and a 5-second maximum wait. Bounded
   * executors (including `quickJsExecutor`) keep their own tighter pool.
   */
  code: object(codeAdmission),
};

const READ_ONLY_REQUIRED = (path: string) =>
  `${path} is required. Choose readOnly: true to refuse every write on /mcp, or readOnly: false to let ` +
  "call_destructive_tool and programs write with MCP client approval. Pools inherit it unless they set their own.";

function assertFlag(value: unknown, path: string): void {
  if (typeof value !== "boolean") throw new ConfigError(`${path} must be true or false.`);
}

function assertPoolReadOnly(value: unknown, path: string): void {
  if (typeof value !== "boolean" && !Array.isArray(value)) {
    throw new ConfigError(`${path} must be true, false, or an array of connector ids.`);
  }
}

const MAX_POOL_DESCRIPTION_LENGTH = 500;

function hasLineBreakOrControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029) return true;
  }
  return false;
}

function assertPoolDescription(value: unknown, path: string): void {
  const trimmed = typeof value === "string" ? value.trim() : undefined;
  if (
    trimmed === undefined ||
    trimmed.length === 0 ||
    trimmed.length > MAX_POOL_DESCRIPTION_LENGTH ||
    hasLineBreakOrControlCharacter(trimmed)
  ) {
    throw new ConfigError(
      `${path} must be text of 1 to ${MAX_POOL_DESCRIPTION_LENGTH} UTF-16 code units after trimming, with no line breaks or control characters.`,
    );
  }
}

function assertMemberList(value: unknown, path: string): void {
  if (!Array.isArray(value)) {
    throw new ConfigError(`${path} must be an array of principal ids, { namespace, id }, or "agent:<name>".`);
  }
}

const pool = {
  /**
   * Whether this pool's endpoint refuses every write: native tool listings
   * omit write tools, search_tools and describe list them with
   * `callable: false`, and every write call is refused. Inherits the deployment's `readOnly` unless set here, in either
   * direction. A non-empty array of connector ids this pool reaches makes the
   * pool writable except on those connectors, which it serves read-only
   * whatever the deployment's `readOnly` is.
   */
  readOnly: opaque<boolean | readonly string[]>({ check: assertPoolReadOnly }),
  /** Connector ids and exact `connector.tool` addresses in this pool. */
  tools: required(
    opaque<readonly string[]>({
      check: (value, path) => {
        if (!Array.isArray(value)) {
          throw new ConfigError(`${path} must be an array of connector ids or connector.tool addresses.`);
        }
      },
    }),
  ),
  /**
   * Exact `connector.tool` write addresses a `readOnly: true` pool serves, or
   * a pool whose `readOnly` lists connectors serves on those connectors.
   * Every other write there stays refused, including one a vendor adds later.
   * Each entry is in the pool's scope; a bare connector id, an address an
   * `api()` catalog lacks, and an address on a connector the pool serves
   * writable throw.
   */
  writes: opaque<readonly string[]>({
    check: (value, path) => {
      if (!Array.isArray(value)) throw new ConfigError(`${path} must be an array of connector.tool addresses.`);
    },
  }),
  /**
   * Connector ids in this pool kept off the roster the endpoint facts give a
   * client for its model. Not access control: calls still work.
   */
  unlisted: opaque<readonly string[]>({
    check: (value, path) => {
      if (!Array.isArray(value)) throw new ConfigError(`${path} must be an array of connector ids.`);
    },
  }),
  /**
   * Ids of the deployment's skill sources this pool's members see. Without
   * it the pool sees none. Source ids only: no per-skill grants.
   */
  skills: opaque<readonly string[]>({
    check: (value, path) => {
      if (!Array.isArray(value)) throw new ConfigError(`${path} must be an array of skill source ids.`);
    },
  }),
  /**
   * Who this pool serves: principal ids in the namespace of the one
   * interactive auth provider, `{ namespace, id }`, or `"agent:<name>"` for a
   * declared agent. All members must be people or all must be agents. People
   * reach it at plain `/mcp`, so a person is a member of at most one pool and
   * a maintainer of none; agents reach it at `/agent/<name>`. Required and
   * non-empty; the pool serves exactly its `tools` to these members and the
   * same 404 to everyone else.
   */
  members: required(
    opaque<readonly MemberRef[]>({ check: assertMemberList }),
    (path) =>
      `${path} is required: list who may open this pool, as principal ids, { namespace, id }, or "agent:<name>".`,
  ),
  /**
   * The Google Workspace address agents in this pool act as, on a Workspace
   * connector whose `subject` is a mapping function. Humans always act as
   * themselves through that mapping, and a fixed `subject` address applies to
   * everyone. Without an owner, a mapping-subject Workspace connector is
   * absent for this pool's agents, as a personal connector is. People use a
   * separate pool and always act as themselves.
   */
  owner: opaque<string>({
    check: (value, path) => {
      if (typeof value !== "string" || !isWorkspaceAddress(value.trim())) {
        throw new ConfigError(`${path} must be a Google Workspace email address.`);
      }
    },
  }),
  /**
   * What this pool is for, in plain words for the model: appended to the MCP
   * `initialize` instructions for its members, so a caller learns its scope
   * ("Team tier: shared tools only."). Trimmed, 1 to 500 UTF-16 code units, no
   * line breaks or control characters. It grants and hides nothing; a
   * maintainer's whole-catalog `/mcp` never shows it.
   */
  description: opaque<string>({ check: assertPoolDescription }),
  /**
   * The tools this pool's endpoints list. `"meta"`, the default, is the six
   * meta-tools. `"native"` lists each downstream tool directly, named
   * `<connector>__<tool>` and annotated from its classification, for clients
   * that run their own tool search; calls take the same invocation path.
   */
  surface: opaque<"meta" | "native">({
    check: (value, path) => {
      if (value !== "meta" && value !== "native") throw new ConfigError(`${path} must be "meta" or "native".`);
    },
  }),
  /**
   * `false` drops `execute_code` from a native pool and lists `read_result`
   * for paging instead. Only valid with `surface: "native"`: the meta surface
   * always includes it.
   */
  executeCode: opaque<boolean>({ check: assertFlag }),
  /**
   * Whether this pool's endpoints ask for connector authorization through an
   * MCP URL elicitation. Inherits the deployment's `authElicitation` unless set
   * here, in either direction.
   */
  authElicitation: opaque<boolean>({ check: assertFlag }),
};

const icon = {
  src: required(text()),
  mimeType: text(),
  sizes: array(text()),
};

const serverInfo = {
  name: text(),
  version: text(),
  /** Human-readable name clients may show instead of `name`. */
  title: text(),
  /** Homepage clients may link from the server listing: an absolute http(s) URL. */
  websiteUrl: opaque<string>({ check: httpUrl }),
  /** MCP icons-spec entries; clients render these instead of a scraped favicon. */
  icons: array(object(icon)),
};

const connectaConfig = {
  connectors: required(
    array(
      opaque<Connector>({
        check: (value, path) => {
          if (isRecord(value) && Object.hasOwn(value, "approval")) {
            throw new ConfigError(
              `${path}.approval was removed; the MCP client owns approval. Set readOnly: true to refuse writes.`,
            );
          }
          if (
            !isRecord(value) ||
            typeof value.id !== "string" ||
            typeof value.listTools !== "function" ||
            typeof value.callTool !== "function"
          ) {
            throw new ConfigError(`${path} must be a Connector: an object with an id, listTools, and callTool.`);
          }
        },
      }),
    ),
  ),
  /**
   * Inbound auth adapters, such as clerkAuth(...). `accessTokens` and agents
   * with `vercel` bindings add their own adapters. When none results, plain
   * /mcp admits a request with no Authorization header as an anonymous caller,
   * `maintainers` must be empty, and construction warns if any connector is
   * configured.
   */
  auth: opaque<InboundAuth | InboundAuth[], readonly InboundAuth[]>({
    check: (value, path) => {
      const list = Array.isArray(value) ? value : [value];
      list.forEach((provider, index) => {
        if (
          !isRecord(provider) ||
          typeof provider.kind !== "string" ||
          typeof provider.authorize !== "function" ||
          ["recognizesCredential", "handleMetadata", "challenge"].some(
            (key) => provider[key] !== undefined && typeof provider[key] !== "function",
          )
        ) {
          throw new ConfigError(
            `${Array.isArray(value) ? `${path}[${index}]` : path} must be an inbound auth adapter.`,
          );
        }
        if (
          provider.recognizesCredential !== undefined &&
          Object.prototype.toString.call(provider.recognizesCredential) === "[object AsyncFunction]"
        ) {
          throw new ConfigError(
            `${Array.isArray(value) ? `${path}[${index}]` : path}.recognizesCredential must be synchronous.`,
          );
        }
        if ("finalRefusals" in provider) {
          throw new ConfigError(
            `${Array.isArray(value) ? `${path}[${index}]` : path}.finalRefusals is retired; use synchronous recognizesCredential.`,
          );
        }
      });
    },
    resolve: (value) => normalizeAuth(value === undefined ? [] : Array.isArray(value) ? value : [value]),
  }),
  /**
   * Agents, declared by name: lowercase letters, digits, `_` and `-`, each
   * unique. With `accessTokens`, each has one `cta_` slot operators issue, rotate, and
   * revoke; nothing outside code adds, renames, or rebinds an agent. Removing
   * a name stops its credentials on the next request. A string name requires
   * `accessTokens`; `{ name, vercel: { team, project, environments? } }` also
   * accepts Vercel OIDC. Requires an immutable team_ ID; prefer a prj_ ID for the project. Environments
   * default to production. Both credential types may coexist.
   * An admitted agent carries `identity.agent` and has no principal, so
   * personal connectors are absent for it. Defaults to none.
   */
  agents: agentConfig,
  /**
   * The people who may use plain `/mcp`, which serves the whole catalog with
   * the deployment's `readOnly`, and who administer the deployment. Same
   * reference forms as pool `members`, people only. Required with inbound
   * auth; a maintainer belongs to no pool.
   */
  maintainers: opaque<readonly MemberRef[]>({ check: assertMemberList }),
  /** Named tool pools, each served to its members only: people at plain `/mcp`, agents at `/agent/<name>`. */
  pools: record(object(pool)),
  /**
   * The deployment's own Agent Skills, each source built with `inlineSkills`,
   * with unique ids. Plain `/mcp` serves every source to maintainers and to an
   * open deployment's anonymous caller; a pool sees the sources its `skills`
   * lists.
   */
  skills: array(
    opaque<SkillSource>({
      check: (value, path) => {
        if (!skillSourceDefinition(value))
          throw new ConfigError(`${path} must be a skill source built with inlineSkills.`);
      },
    }),
  ),
  /** Exact connector id -> tool name -> verdict. Hidden tools cannot be discovered or called.
   * `"read"` applies only where the source is silent, and asserts the call is safe to repeat; a
   * source's declared write stays a write and is reported. `"read-repeatable"` also serves a
   * declared write as a read: the deployment has checked it and accepts that hosts may repeat it.
   * Unknown static names fail construction; absent runtime names stay dormant and are reported. */
  classification: record(
    record(
      opaque<ClassificationOverride>({
        check: (value, path) => {
          if (value !== "read" && value !== "read-repeatable" && value !== "write" && value !== "hidden") {
            throw new ConfigError(`${path} must be "read", "read-repeatable", "write", or "hidden".`);
          }
        },
      }),
    ),
  ),
  /**
   * The deployment's one store: `d1Storage(env.CONNECTA_DB)` from
   * `@zackbart/connecta/d1` on Workers, `sqliteStorage(path)` from
   * `@zackbart/connecta/sqlite` on Node. Defaults to memoryStorage(), which
   * forgets everything on restart.
   * Custom adapters must declare `capabilities.absoluteExpiry: true` and honor
   * `expiresAtMs` on set and compareAndSet; older adapters fail construction.
   */
  storage: opaque<KVStorage, KVStorage>({
    check: (value, path) => {
      const missing = STORAGE_METHODS.filter((method) => !hasMethods(value, [method]));
      if (missing.length > 0)
        throw new ConfigError(
          `${path} must implement ${missing.join(" and ")}. ` +
            "Use d1Storage(env.CONNECTA_DB) from @zackbart/connecta/d1 on Workers, " +
            "sqliteStorage(path) from @zackbart/connecta/sqlite on Node, or " +
            "memoryStorage() in tests. Workers KV is not supported: it is eventually " +
            "consistent and cannot compare-and-set.",
        );
      if (!isRecord(value) || !isRecord(value.capabilities) || value.capabilities.absoluteExpiry !== true) {
        throw new ConfigError(
          `${path} must declare capabilities.absoluteExpiry: true and honor expiresAtMs on set and compareAndSet. ` +
            "Upgrade the storage adapter before declaring this capability.",
        );
      }
    },
    resolve: (value) => value ?? memoryStorage(),
  }),
  /**
   * Public base URL. Defaults to the request origin per-request, except that
   * clerkAuth requires it here or as its own `publicUrl`. Configuring an HTTPS
   * URL also redirects matching inbound HTTP requests to HTTPS.
   */
  publicUrl: opaque<string>({ check: httpUrl }),
  /**
   * Whether a host that declares MCP URL elicitation receives a call's
   * connector authorization as an `input_required` URL prompt. `false` returns
   * the authorization handoff (`authorizationUrl`, `nextAction`) in the failed
   * call's result at once, as a host without URL elicitation receives it: set
   * it for hosts that declare URL elicitation but never show the prompt. Pools
   * inherit it unless they set their own. Default true.
   */
  authElicitation: opaque<boolean, boolean>({
    check: assertFlag,
    resolve: (value) => value ?? D.authElicitation,
  }),
  /**
   * Exact browser MCP origins, or "*". Defaults to publicUrl's origin and
   * HTTP(S) loopback origins at any port. Originless clients are admitted.
   */
  allowedOrigins: opaque<readonly string[] | "*">({
    check: (value) => {
      if (value !== "*" && (!Array.isArray(value) || !value.every(isExactOrigin))) {
        throw new ConfigError('ConnectaConfig.allowedOrigins must be an array of exact HTTP(S) origins or "*".');
      }
    },
  }),
  /** Optional recorder and reader, created by activityHistory() from /activity. */
  activity: opaque<ActivityModule>({
    check: (value) => {
      if (!isRecord(value) || typeof value.recordTool !== "function") {
        throw new ConfigError("ConnectaConfig.activity must be created with activityHistory(...)");
      }
    },
  }),
  /**
   * Replaceable owner-partitioned credential storage. Omit for config-owned
   * secrets. With any OAuth connector it must implement `seal` and `open`.
   */
  vault: opaque<CredentialVault>({
    check: (value) => {
      if (
        !hasMethods(value, ["get", "getAll", "set", "setAll", "metadata", "delete"]) ||
        ["seal", "open", "signOAuthHandoff", "verifyOAuthHandoff"].some(
          (key) => !["undefined", "function"].includes(typeof (value as Record<string, unknown>)[key]),
        )
      ) {
        throw new ConfigError("ConnectaConfig.vault must implement CredentialVault");
      }
    },
  }),
  /**
   * External secret stores a shared credential field can be bound to instead
   * of holding a stored value. Ids are unique; each source's `allow` lists
   * the vaults or reference prefixes it may resolve. Needs a `vault` that
   * stores bindings, such as encryptedCredentialVault.
   */
  secretSources: array(
    opaque<SecretSource>({
      check: (value, path) => {
        const problem = secretSourceProblem(value);
        if (problem) throw new ConfigError(`${path} ${problem}.`);
      },
    }),
  ),
  /** Optional connection UI, created by operatorUi() from /ui. */
  ui: opaque<OperatorSurface>({
    check: (value) => {
      if (
        !hasMethods(value, ["handle", "credentialHandoffUrl"]) ||
        !Array.isArray((value as Record<string, unknown>).reservedPaths)
      ) {
        throw new ConfigError("ConnectaConfig.ui must be created with operatorUi(...)");
      }
    },
  }),
  /** Optional agent tokens for the declared `agents`, created by accessTokens() from /auth/access-tokens. */
  accessTokens: opaque<AccessTokensModule>({
    check: (value) => {
      const auth = isRecord(value) ? value.auth : undefined;
      if (
        !hasMethods(value, ["handle", "slots", "forAgents"]) ||
        !isRecord(auth) ||
        typeof auth.authorize !== "function" ||
        auth.interactiveOperator
      ) {
        throw new ConfigError(
          "ConnectaConfig.accessTokens must be created with accessTokens(storage) from " +
            "@zackbart/connecta/auth/access-tokens; reuse your existing storage to preserve tokens",
        );
      }
    },
  }),
  /** Tool-catalog TTL bounds and probe deadlines. */
  discovery: object(discovery),
  /** Deployment-wide call deadlines and result paging threshold. */
  calls: object(calls),
  /** Runtime-wide transient result stash limits, shared across subjects. */
  results: object(results),
  /** Budgets for execute_code programs: host calls, writes, and `connecta.emit`. */
  execute: object(execute),
  /**
   * Runtime-portable server-memory boundaries. `/health` and operator routes
   * do not consume these permits, so they remain responsive during MCP
   * saturation.
   */
  admission: object(admission),
  /** Payload-free request timing logs; 0 disables tracing, 1 samples every MCP request. */
  timingTraceSampleRate: opaque<number, number>({
    check: (value, path) => {
      if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1)
        throw new ConfigError(`${path} must be a finite number between 0 and 1.`);
    },
    resolve: (value) => value ?? 0,
  }),
  /** Diagnostic output. Use "silent" to disable all diagnostic logging. */
  logger: opaque<Logger | "silent", Logger>({
    check: (value, path) => {
      if (value !== "silent" && !hasMethods(value, ["debug", "info", "warn", "error"])) {
        throw new ConfigError(`${path} must be a Logger or "silent".`);
      }
    },
    resolve: resolveLogger,
  }),
  serverInfo: object(serverInfo),
  /** Deployment metadata exposed by /health (for example a Worker version). */
  deploymentInfo: opaque<Record<string, unknown>>({
    check: (value, path) => {
      if (!isRecord(value)) throw new ConfigError(`${path} must be an object.`);
    },
  }),
  /**
   * Required sandbox for `execute_code`. Workers use
   * `workerExecutor({ loader: env.LOADER })` from
   * `@zackbart/connecta/worker`; Node uses `quickJsExecutor()` from
   * `@zackbart/connecta/quickjs`. Direct upstream DynamicWorkerExecutor
   * construction throws because its request-owned handles cannot be released.
   * Custom sandboxes explicitly opt in with
   * `customExecutor(myExecutor, { lifecycle: "self-managed" })`.
   */
  executor: required(
    opaque<Executor>({
      check: (value) => assertExecutor(value as Executor),
    }),
    () =>
      "ConnectaConfig.executor is required. Configure quickJsExecutor() from " +
      '"@zackbart/connecta/quickjs" on Node, or ' +
      "workerExecutor({ loader: env.LOADER }) from " +
      '"@zackbart/connecta/worker" around DynamicWorkerExecutor on Workers.',
  ),
  /**
   * Required. Whether the default /mcp endpoint refuses every write. `true`:
   * native tool listings omit write tools, search_tools and describe list
   * them with `callable: false`, and call_tool, call_destructive_tool, and
   * program writes are refused.
   * `false`: call_destructive_tool and programs may write, and the MCP
   * client owns approval. Pools inherit it unless they set their own. It has
   * no default while deployments migrate from `trust` (#820).
   */
  readOnly: required(opaque<boolean, boolean>({ check: assertFlag }), (path) => READ_ONLY_REQUIRED(path)),
};

const CONFIG = object(connectaConfig);

/** A deployment's whole configuration, passed to `createConnecta`. */
export type ConnectaConfig = ConfigInput<typeof connectaConfig>;
/** Tool-catalog TTL bounds and probe deadlines. */
export type ConnectaDiscoveryConfig = ConfigInput<typeof discovery>;
/** Deployment-wide call deadlines and inline-result paging thresholds. */
export type ConnectaCallsConfig = ConfigInput<typeof calls>;
/** Runtime-wide bounds for transient direct-call result paging. */
export type ConnectaResultsConfig = ConfigInput<typeof results>;
/** Budgets for execute_code programs: host calls and rich output (`connecta.emit`). */
export type ConnectaExecuteConfig = ConfigInput<typeof execute>;
export type AdmissionPoolConfig = ConfigInput<typeof codeAdmission>;
export type RequestAdmissionConfig = ConfigInput<typeof requestAdmission>;
/** Runtime-portable server-memory boundaries for `/mcp` and fallback code-mode work. */
export type ConnectaAdmissionConfig = ConfigInput<typeof admission>;
/**
 * A named tool pool: exactly its `tools`, to its `members` only, people at
 * plain `/mcp` and agents at `/agent/<name>`.
 */
export type ConnectaPoolConfig = ConfigInput<typeof pool>;

type Parsed = ConfigOutput<typeof connectaConfig>;

/**
 * The configuration a Connecta runs with: validated, every default applied,
 * auth ordered, and `serverInfo` named and versioned. Built once by createConnecta; nothing downstream re-derives it.
 */
export interface ResolvedConfig extends Omit<Parsed, "serverInfo" | "agents"> {
  readonly agents: readonly string[];
  /** `serverInfo` with its name and version defaults applied. */
  readonly serverInfo: {
    readonly name: string;
    readonly version: string;
    readonly title?: string;
    readonly websiteUrl?: string;
    readonly icons?: Array<{ src: string; mimeType?: string; sizes?: string[] }>;
  };
}

function rejectUnknownOptions(paths: string[]): void {
  if (paths.length === 0) return;
  throw new ConfigError(
    `Unknown Connecta configuration option${paths.length === 1 ? "" : "s"}:\n` +
      paths.map((path) => `- ${path}`).join("\n") +
      (paths.includes("ConnectaConfig.credentials")
        ? "\nUse vault: encryptedCredentialVault(storage, key) from @zackbart/connecta/credentials."
        : "") +
      (paths.includes("ConnectaConfig.branding")
        ? "\nMove branding into ui: operatorUi({ branding }) from @zackbart/connecta/ui."
        : "") +
      (paths.includes("ConnectaConfig.execute.approval")
        ? "\nexecute.approval was removed. The MCP client owns approval; set readOnly: true on the deployment or a pool to refuse writes."
        : ""),
  );
}

function carriesBearerLinks(publicUrl: string | undefined): boolean {
  if (!publicUrl) return false;
  const { protocol, hostname } = new URL(publicUrl);
  return protocol === "https:" || classifyHost(hostname) === "loopback";
}

function assertCoherent(config: Parsed): void {
  if (
    config.discovery.catalogMinTtlSeconds > config.discovery.catalogMaxTtlSeconds ||
    config.discovery.catalogMaxTtlSeconds > 86_400
  ) {
    throw new ConfigError("ConnectaConfig.discovery requires catalogMinTtlSeconds <= catalogMaxTtlSeconds <= 86400.");
  }
  if (config.discovery.catalogZeroTtlSeconds > config.discovery.catalogMaxTtlSeconds) {
    throw new ConfigError("ConnectaConfig.discovery requires catalogZeroTtlSeconds <= catalogMaxTtlSeconds.");
  }
  const sourceIds = new Set<string>();
  const skills = config.skills ?? [];
  for (let index = 0; index < skills.length; index++) {
    const source = skills[index];
    if (!source)
      throw new ConfigError(`ConnectaConfig.skills[${index}] must be a skill source built with inlineSkills.`);
    if (sourceIds.has(source.id))
      throw new ConfigError(`ConnectaConfig.skills[${index}] repeats the source id "${source.id}".`);
    sourceIds.add(source.id);
  }
  const { vault } = config;
  assertSecretSources(config.secretSources);
  if (config.secretSources?.length && !offersReferences(vault)) {
    throw new ConfigError(
      "ConnectaConfig.secretSources needs a vault that stores references (setBound and snapshot): " +
        "use encryptedCredentialVault(storage, key) from @zackbart/connecta/credentials.",
    );
  }
  const oauth = config.connectors.find((connector) => connector.startAuth);
  if (oauth && vault && (typeof vault.seal !== "function" || typeof vault.open !== "function")) {
    throw new ConfigError(
      `ConnectaConfig.vault must implement both seal and open: connector ${quotedForLogLine(oauth.id)} stores downstream OAuth ` +
        "tokens, client registration and PKCE verifiers through it. Use encryptedCredentialVault(storage, key) " +
        "from @zackbart/connecta/credentials, or add both methods.",
    );
  }
  if (config.agents.some((agent) => !agent.vercel) && !config.accessTokens) {
    throw new ConfigError(
      "ConnectaConfig.agents needs accessTokens: accessTokens(storage) from @zackbart/connecta/auth/access-tokens " +
        "holds each agent's token slot.",
    );
  }
  if (config.results.downloads && !carriesBearerLinks(config.publicUrl)) {
    throw new ConfigError(
      "ConnectaConfig.results.downloads needs publicUrl on https, or http on a loopback host for local development: " +
        "a download link is a secret, so its origin is never taken from a request and it never crosses a network in the clear.",
    );
  }
  if (!config.publicUrl && config.auth.some((provider) => provider.requiresPublicUrl)) {
    throw new ConfigError(
      "ConnectaConfig.publicUrl is required with clerkAuth, which checks tokens and sessions against it: " +
        "set it, or clerkAuth({ publicUrl }), to this deployment's URL, http://localhost:<port> for local development.",
    );
  }
  for (const { appOrigins = [], sharedAppOrigins = [] } of config.auth) {
    if (!appOrigins.every(isAppOrigin) || new Set(appOrigins).size !== appOrigins.length)
      throw new ConfigError("a provider's `appOrigins` must be distinct exact HTTPS origins, or HTTP on loopback.");
    if (!sharedAppOrigins.every((origin) => appOrigins.includes(origin)))
      throw new ConfigError("every `sharedAppOrigins` entry must also be in the same provider's `appOrigins`.");
  }
  if (config.publicUrl && configuredAppOrigins(config.auth).includes(new URL(config.publicUrl).origin)) {
    throw new ConfigError(
      "clerkAuth `appOrigins` must not list this deployment's own publicUrl: its pages would lose their shared connections.",
    );
  }
}

/**
 * Validate a configuration and apply every default. Unknown keys are refused
 * first, before any value is read, so a typo beside a getter or a secret
 * neither runs it nor echoes it; then each present value is checked in
 * schema order and the first mistake throws with its path.
 */
export function resolveConfig(config: ConnectaConfig): ResolvedConfig {
  return readConfig(config).resolved;
}

/**
 * {@link resolveConfig}, also returning the plain copy it resolved: the
 * configuration as read through property descriptors, which is what any later
 * question about what the deployment set explicitly must read, never the
 * caller's object, whose getters or Proxy traps must not run.
 */
export function readConfig(config: ConnectaConfig): { input: ConnectaConfig; resolved: ResolvedConfig } {
  const read = readPlain(config, "ConnectaConfig", CONFIG);
  rejectUnknownOptions(read.unknown);
  const input = read.value as ConnectaConfig;
  const parsed = CONFIG.parse(input, "ConnectaConfig");
  assertCoherent(parsed);
  const info = {
    ...parsed.serverInfo,
    name: parsed.serverInfo.name ?? "connecta",
    version: parsed.serverInfo.version ?? CONNECTA_VERSION,
  } as ResolvedConfig["serverInfo"];
  const agents = Object.freeze(parsed.agents.map((agent) => agent.name));
  const accessTokens = parsed.accessTokens?.forAgents(agents);
  const vercel = vercelAgentAuth(parsed.agents);
  const resolved: ResolvedConfig = Object.freeze({
    ...parsed,
    agents,
    accessTokens,
    auth: normalizeAuth([...(accessTokens ? [accessTokens.auth] : []), ...(vercel ? [vercel] : []), ...parsed.auth]),
    serverInfo: Object.freeze(info),
  });
  registerAgentDescriptions(resolved, parsed.agents, accessTokens !== undefined);
  return { input, resolved };
}

/**
 * Declare a deployment's configuration as a function of its environment:
 * `process.env` on Node, the Worker's `env` bindings on Workers. Optional
 * modules are ordinary type-checked expressions —
 * `vault: env.KEY ? encryptedCredentialVault(storage, env.KEY) : undefined` —
 * rather than commented blocks, and the entry file stays a few lines: it
 * imports the default export of its `connecta.config.ts` and calls
 * `createConnecta(config(process.env))`.
 *
 * The factory runs when the entry calls it, never at import, so a Worker can
 * import it at global scope. Validation still happens in createConnecta.
 */
export function defineConfig<Env>(factory: (env: Env) => ConnectaConfig): (env: Env) => ConnectaConfig {
  return factory;
}

/** The execute_code budgets a runner enforces, read from one resolved config. */
export function executeLimits(config: ResolvedConfig) {
  return {
    discoveryConcurrency: config.discovery.concurrency,
    probeTimeoutMs: config.discovery.probeTimeoutMs,
    maxEmittedBytes: config.execute.maxEmittedBytes,
    maxEmittedBlocks: config.execute.maxEmittedBlocks,
    maxHostCalls: config.execute.maxHostCalls,
    hostCallTimeoutMs: config.execute.hostCallTimeoutMs,
    watchdogMs: config.execute.watchdogMs,
    maxWrites: config.execute.maxWrites,
    maxResultChars: config.execute.maxResultChars,
  };
}
