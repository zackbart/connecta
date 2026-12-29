/** How one family's values are written and read back. */
export interface Codec<V> {
  readonly name: "text" | "json";
  encode(value: V): string;
  decode(raw: string): V;
}

const textCodec: Codec<string> = {
  name: "text",
  encode: (value) => value,
  decode: (raw) => raw,
};

/** JSON. Decoding returns `unknown`: the reader validates the shape. */
export const jsonCodec: Codec<unknown> = {
  name: "json",
  encode: (value) => JSON.stringify(value),
  decode: (raw) => JSON.parse(raw) as unknown,
};

type KeyTtl =
  | { readonly kind: "durable" }
  | { readonly kind: "fixed"; readonly seconds: number }
  | { readonly kind: "configured"; readonly by: string };

interface KeyFamily {
  readonly name: string;
  readonly scope: "root" | "partition" | "connector";
  readonly prefixes: readonly string[];
  readonly version: {
    readonly number: number;
    readonly in: "key" | "value" | "untagged";
  };
  readonly codec: Codec<string> | Codec<unknown>;
  readonly ttl: KeyTtl;
  readonly durable: boolean;
}

declare const storageKey: unique symbol;
export type StorageKey = string & { readonly [storageKey]: true };

type Keyed = { readonly family: KeyFamily } & Record<string, unknown>;

/** SQL TEXT keys must round-trip on every supported Node and D1 runtime. */
export function validateStorageKey(key: string): StorageKey {
  if (key.includes("\0")) {
    throw new TypeError("Storage keys and list prefixes must not contain U+0000 (NUL)");
  }
  return key as StorageKey;
}

/** Namespaces core hands to the subsystems below. */
export const scopes = {
  principal: (principalKey: string) => validateStorageKey(`principal:${principalKey}:`),
  connector: (connectorId: string) => validateStorageKey(`conn:${connectorId}:`),
  results: "results:",
  subject: (subjectKey: string) => validateStorageKey(`subject:${subjectKey}:`),
} as const;

/** Seconds a stashed result stays readable through paging. */
export const RESULT_TTL_SECONDS = 900;

/**
 * A stashed result: chunk 0 at `result:<id>`, chunk n at `result:<id>#<n>`.
 * The value is the paging envelope `src/meta-tools.ts` writes and reads, or at
 * chunk 0 the refusal `src/result-seal.ts` writes for a result it did not publish.
 */
export const resultKeys = {
  family: {
    name: "result",
    scope: "partition",
    prefixes: ["result:"],
    version: { number: 4, in: "value" },
    codec: textCodec,
    ttl: { kind: "fixed", seconds: RESULT_TTL_SECONDS },
    durable: false,
  },
  chunk: (id: string, index: number) => validateStorageKey(index === 0 ? `result:${id}` : `result:${id}#${index}`),
} as const satisfies Keyed;

/** Seconds a download link accepts new transfers. */
export const RESULT_LINK_TTL_SECONDS = 300;

/**
 * A download link to one stashed result, under the SHA-256 of its token. The
 * value names the result and the caller it was issued to, never the token.
 */
export const resultLinkKeys = {
  family: {
    name: "result-link",
    scope: "root",
    prefixes: ["result-link:v1:"],
    version: { number: 1, in: "key" },
    codec: jsonCodec,
    ttl: { kind: "configured", by: "five minutes, or the stashed result's expiry once a transfer starts" },
    durable: false,
  },
  link: (tokenHash: string) => validateStorageKey(`result-link:v1:${tokenHash}`),
} as const satisfies Keyed;

/** Random key for opaque operator viewer partitions; never leaves storage. */
export const operatorViewerKeys = {
  family: {
    name: "operator-viewer-key",
    scope: "root",
    prefixes: ["operator-viewer:v1:"],
    version: { number: 1, in: "key" },
    codec: textCodec,
    ttl: { kind: "durable" },
    durable: false,
  },
  signingKey: "operator-viewer:v1:signing",
} as const satisfies Keyed;

/** A deployment's random HMAC key for bound continuation cursors; never expires or leaves storage. */
export const continuationKeys = {
  family: {
    name: "continuation-key",
    scope: "root",
    prefixes: ["continuation-key:v1:"],
    version: { number: 1, in: "key" },
    codec: textCodec,
    ttl: { kind: "durable" },
    durable: true,
  },
  signingKey: "continuation-key:v1:signing",
} as const satisfies Keyed;

/**
 * The runtime-wide result stash ledger: every live stash entry's reservation
 * id, byte charge, and expiry. One record, swapped by compare-and-set, so the
 * stash bounds hold across isolates and processes sharing the store.
 */
export const stashLedgerKeys = {
  family: {
    name: "result-stash-ledger",
    scope: "root",
    prefixes: ["result-stash:v1:"],
    version: { number: 1, in: "key" },
    codec: jsonCodec,
    ttl: { kind: "configured", by: "latest live stash reservation deadline" },
    durable: false,
  },
  ledger: "result-stash:v1:ledger",
} as const satisfies Keyed;

/** Storage-side proof that a stash charge's absolute deadline has passed. */
export const stashExpiryKeys = {
  family: {
    name: "result-stash-expiry",
    scope: "root",
    prefixes: ["result-stash-expiry:v1:"],
    version: { number: 1, in: "key" },
    codec: textCodec,
    ttl: { kind: "configured", by: "probed stash charge deadline" },
    durable: false,
  },
  deadline: (expiresAtMs: number) => `result-stash-expiry:v1:${expiresAtMs}`,
} as const satisfies Keyed;

/**
 * A persisted downstream catalog: the manifest at `catalog:<id>`, then its
 * chunks at `catalog:<id>:chunk:<revision>:<index>`.
 */
export const catalogKeys = {
  family: {
    name: "catalog",
    scope: "root",
    prefixes: ["catalog:"],
    version: { number: 3, in: "value" },
    codec: textCodec,
    ttl: {
      kind: "configured",
      by: "retired catalog layout; expires on its original TTL",
    },
    durable: false,
  },
  manifest: (connectorId: string) => validateStorageKey(`catalog:${connectorId}`),
  chunk: (connectorId: string, revision: string, index: number) =>
    validateStorageKey(`catalog:${connectorId}:chunk:${revision}:${index}`),
} as const satisfies Keyed;

/** How long a connector-health record outlives its retry time, fencing the next probe's claim. */
export const CONNECTOR_HEALTH_LINGER_MS = 60_000;

/**
 * Bounded connector health by connector id and a digest of the owner
 * partition and described configuration. `discovery` holds the latest failed
 * discovery's typed code, observation time, retry time and the catalog
 * generation it saw; `status` the operator page's latest status observation
 * (state, problem code, tool count, observation time, generation). Values
 * never carry downstream text, tools or credentials.
 */
export const connectorHealthKeys = {
  family: {
    name: "connector-health",
    scope: "root",
    prefixes: ["connector-health:v1:"],
    version: { number: 1, in: "key" },
    codec: jsonCodec,
    ttl: { kind: "configured", by: "discovery: retry time plus 60 seconds; status: 120 seconds" },
    durable: false,
  },
  prefix: (connectorId: string) => validateStorageKey(`connector-health:v1:${connectorId}:`),
  discovery: (connectorId: string, partitionDigest: string) =>
    validateStorageKey(`connector-health:v1:${connectorId}:${partitionDigest}:discovery`),
  status: (connectorId: string, partitionDigest: string) =>
    validateStorageKey(`connector-health:v1:${connectorId}:${partitionDigest}:status`),
} as const satisfies Keyed;

export const CATALOG_REFRESH_COOLDOWN_MS = 60_000;

export const catalogRefreshKeys = {
  family: {
    name: "catalog-refresh",
    scope: "root",
    prefixes: ["catalog-refresh:v1:"],
    version: { number: 1, in: "key" },
    codec: textCodec,
    ttl: { kind: "fixed", seconds: CATALOG_REFRESH_COOLDOWN_MS / 1000 },
    durable: false,
  },
  startedAt: (connectorId: string) => validateStorageKey(`catalog-refresh:v1:${connectorId}`),
} as const satisfies Keyed;

const responseCacheLocatorPrefix = (id: string, config: string) =>
  validateStorageKey(`response-cache:v1:${id}:${config}:`);
const responseCacheLocatorSeparator = ":";

/**
 * SDK catalog response cache, complete manifests published after their chunks.
 * Secret-bearing inputs reach these keys only through `secretDigest`.
 */
export const responseCacheKeys = {
  family: {
    name: "response-cache",
    scope: "root",
    prefixes: ["response-cache:v1:"],
    version: { number: 1, in: "key" },
    codec: textCodec,
    ttl: {
      kind: "configured",
      by: "bounded downstream ttlMs; generations, refusal fences, hash refresh baselines and search records expire after 48 hours",
    },
    durable: false,
  },
  prefix: (id: string) => validateStorageKey(`response-cache:v1:${id}:`),
  generation: (id: string) => validateStorageKey(`response-cache:v1:${id}:generation`),
  namespace: (id: string, config: string, generation: string) =>
    validateStorageKey(`${responseCacheLocatorPrefix(id, config)}${generation}${responseCacheLocatorSeparator}`),
  locatorPrefix: responseCacheLocatorPrefix,
  locatorSeparator: responseCacheLocatorSeparator,
  locatedEntry: (prefix: string, generation: string, partition: string) =>
    validateStorageKey(`${prefix}${generation}${responseCacheLocatorSeparator}${partition}`),
  entry: (namespace: string, partition: string) => validateStorageKey(`${namespace}${partition}`),
  refreshDigest: (id: string, config: string, partition: string) =>
    validateStorageKey(`response-cache:v1:${id}:refresh-digest:${config}:${partition}`),
  chunk: (entry: string, revision: string, index: number) => validateStorageKey(`${entry}:chunk:${revision}:${index}`),
  chunkSuffix: (partition: string, revision: string, index: number) =>
    validateStorageKey(`${partition}:chunk:${revision}:${index}`),
  search: (entry: string) => validateStorageKey(`${entry}:search`),
} as const satisfies Keyed;

/** A GitHub skill source's snapshot expires this long after its last revalidation. */
export const GITHUB_SKILL_SNAPSHOT_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * The largest file a GitHub skill source stores: its base64 value is at most
 * 1 MiB, the per-value ceiling the catalog chunks keep, well under D1's
 * 2,000,000-byte row limit.
 */
export const MAX_GITHUB_SKILL_FILE_BYTES = 768 * 1024;

/**
 * A GitHub skill source's snapshots, under the source id and a storage
 * partition: a digest of the repository, path, ref and token, keyed by the
 * credential vault's storage digest key when there is a token, so nothing
 * stored under one token is used under another. `snapshot` names the
 * published revision, its manifest digest and when each row it relies on was
 * written; the manifest's chunks sit at `manifest:<digest>:<index>:<written at>`
 * and each file's base64 bytes at `file:<git blob sha>:<sha-256 hex>:<written
 * at>`, so a resumed sync learns what an interrupted one stored from one
 * listing. A snapshot is published by compare-and-set only after every chunk
 * and file it names is stored. Nothing is deleted: rows expire 30 days after
 * they are written and a snapshot whose oldest row is 15 days old is stored
 * again. `lease` arbitrates one checker at a time; `hold` holds back the next
 * check until an epoch-millisecond time. No key or value carries a token.
 */
export const skillSourceKeys = {
  family: {
    name: "skill-source",
    scope: "root",
    prefixes: ["skill-source:v1:"],
    version: { number: 1, in: "key" },
    codec: textCodec,
    ttl: {
      kind: "configured",
      by: "snapshot: seven days after its last revalidation, and never past its oldest row; files and manifest chunks: 30 days after they are written; lease: 30 seconds, extended while its holder makes progress; hold: the next permitted check",
    },
    durable: false,
  },
  prefix: (sourceId: string, partition: string) => validateStorageKey(`skill-source:v1:${sourceId}:${partition}:`),
  snapshot: (prefix: string) => validateStorageKey(`${prefix}snapshot`),
  lease: (prefix: string) => validateStorageKey(`${prefix}lease`),
  hold: (prefix: string) => validateStorageKey(`${prefix}hold`),
  manifestDigestPrefix: (prefix: string, digest: string) => validateStorageKey(`${prefix}manifest:${digest}:`),
  manifest: (prefix: string, digest: string, index: number, writtenAt: number) =>
    validateStorageKey(`${prefix}manifest:${digest}:${index}:${writtenAt}`),
  filePrefix: (prefix: string) => validateStorageKey(`${prefix}file:`),
  file: (prefix: string, blob: string, sha256: string, writtenAt: number) =>
    validateStorageKey(`${prefix}file:${blob}:${sha256}:${writtenAt}`),
} as const satisfies Keyed;

/** Seconds an OAuth callback's owner binding stays claimable. */
export const OAUTH_HANDOFF_TTL_SECONDS = 15 * 60;

/** The principal that started an OAuth flow, by connector and state digest. */
export const oauthHandoffKeys = {
  family: {
    name: "oauth-handoff",
    scope: "root",
    prefixes: ["oauth-handoff:v1:", "oauth-return:v1:"],
    version: { number: 1, in: "key" },
    codec: textCodec,
    ttl: { kind: "fixed", seconds: OAUTH_HANDOFF_TTL_SECONDS },
    durable: false,
  },
  handoff: (connectorId: string, stateHash: string) =>
    validateStorageKey(`oauth-handoff:v1:${connectorId}:${stateHash}`),
  returnTo: (connectorId: string, stateHash: string, principalHash: string) =>
    validateStorageKey(`oauth-return:v1:${connectorId}:${stateHash}:${principalHash}`),
} as const satisfies Keyed;

/**
 * Connecta-issued `cta_` access tokens: token records, digest lookups, one
 * slot per declared agent naming its live record, and a never-deleted claim per
 * legacy record an adoption has taken. `active` is the capacity
 * ledger releases before 0.33 wrote; nothing writes it now.
 */
export const accessTokenKeys = {
  family: {
    name: "access-token",
    scope: "root",
    prefixes: ["access-token:v1:"],
    version: { number: 1, in: "key" },
    codec: jsonCodec,
    ttl: { kind: "durable" },
    durable: true,
  },
  recordPrefix: "access-token:v1:record:",
  record: (id: string) => validateStorageKey(`access-token:v1:record:${id}`),
  lookup: (tokenHash: string) => validateStorageKey(`access-token:v1:lookup:${tokenHash}`),
  agent: (name: string) => validateStorageKey(`access-token:v1:agent:${name}`),
  adopted: (legacyRecordId: string) => validateStorageKey(`access-token:v1:adopted:${legacyRecordId}`),
  active: "access-token:v1:active",
} as const satisfies Keyed;

/** Latest successful agent endpoint admission; name and timestamp only. */
export const agentObservationKeys = {
  family: {
    name: "agent-observation",
    scope: "root",
    prefixes: ["agent-observation:v1:"],
    version: { number: 1, in: "key" },
    codec: textCodec,
    ttl: { kind: "durable" },
    durable: true,
  },
  agent: (name: string) => validateStorageKey(`agent-observation:v1:${name}`),
} as const satisfies Keyed;

/**
 * A vault credential, sealed: `credential:v1` inside its connector's
 * namespace, under the owner's principal partition when it is personal.
 */
export const credentialKeys = {
  family: {
    name: "credential",
    scope: "connector",
    prefixes: ["credential:v1"],
    version: { number: 1, in: "key" },
    codec: jsonCodec,
    ttl: { kind: "durable" },
    durable: true,
  },
  credential: (connectorId: string, owner?: string) =>
    `${owner ? scopes.principal(owner) : ""}${scopes.connector(connectorId)}credential:v1`,
} as const satisfies Keyed;

/** Seconds a consent's flow record stays claimable, the same as its link. */
export const OAUTH_FLOW_TTL_SECONDS = 15 * 60;

/**
 * Downstream OAuth's grant in a connector's namespace, layout 3: one record
 * per owner at `oauth:grant`, holding the epoch, the latest consent's state
 * digest, and the sealed client, tokens, and discovery. Every write is a
 * compare-and-set against the exact record read, so a write a restart
 * overtook cannot land.
 */
export const oauthGrantKeys = {
  family: {
    name: "oauth-grant",
    scope: "connector",
    prefixes: ["oauth:grant"],
    version: { number: 3, in: "value" },
    codec: jsonCodec,
    ttl: { kind: "durable" },
    durable: true,
  },
  grant: "oauth:grant",
} as const satisfies Keyed;

/**
 * One consent: `oauth:flow:<sha256(state)>`, holding its epoch, consent URL,
 * and sealed PKCE verifier. The callback claims it by compare-and-set before
 * the code leaves, so consumption is recorded on that consent alone.
 */
export const oauthFlowKeys = {
  family: {
    name: "oauth-flow",
    scope: "connector",
    prefixes: ["oauth:flow:"],
    version: { number: 1, in: "value" },
    codec: jsonCodec,
    ttl: { kind: "fixed", seconds: OAUTH_FLOW_TTL_SECONDS },
    durable: false,
  },
  prefix: "oauth:flow:",
  flow: (stateDigest: string) => validateStorageKey(`oauth:flow:${stateDigest}`),
} as const satisfies Keyed;

/** Shared-storage lifetime of a refresh holder, longer than its HTTP deadline. */
export const OAUTH_REFRESH_LEASE_SECONDS = 120;
export const oauthRefreshKeys = {
  family: {
    name: "oauth-refresh",
    scope: "connector",
    prefixes: ["oauth:refresh:"],
    version: { number: 1, in: "value" },
    codec: jsonCodec,
    ttl: { kind: "durable" },
    durable: true,
  },
  prefix: "oauth:refresh:",
  lease: (epoch: string, tokenDigest: string) => validateStorageKey(`oauth:refresh:${epoch}:${tokenDigest}`),
} as const satisfies Keyed;

/** One fingerprint's dispatch and resolution across epochs. Never expire or delete these records. */
export const oauthRefreshSpentKeys = {
  family: {
    name: "oauth-refresh-spent",
    scope: "connector",
    prefixes: ["oauth:refresh-spent:"],
    version: { number: 1, in: "value" },
    codec: jsonCodec,
    ttl: { kind: "durable" },
    durable: true,
  },
  spent: (tokenDigest: string) => validateStorageKey(`oauth:refresh-spent:${tokenDigest}`),
} as const satisfies Keyed;

/** Expiry is storage-owned; dispatched fingerprints themselves never expire. */
export const oauthRefreshActiveKeys = {
  family: {
    name: "oauth-refresh-active",
    scope: "connector",
    prefixes: ["oauth:refresh-active:"],
    version: { number: 1, in: "value" },
    codec: jsonCodec,
    ttl: { kind: "fixed", seconds: OAUTH_REFRESH_LEASE_SECONDS },
    durable: false,
  },
  prefix: "oauth:refresh-active:",
  holder: (epoch: string, holder: string) => validateStorageKey(`oauth:refresh-active:${epoch}:${holder}`),
} as const satisfies Keyed;

/**
 * Single-use browser links and forced resets (`used`/`started`/`failed`), MRTR
 * rounds, and short links: a sealed, signed link under the SHA-256 of the
 * connector id it names and its id.
 */
export const oauthConnectKeys = {
  family: {
    name: "oauth-connect",
    scope: "connector",
    prefixes: ["oauth:connect-used:", "oauth:connect-reset:", "oauth:request-used:", "oauth:connect-link:"],
    version: { number: 1, in: "untagged" },
    codec: textCodec,
    ttl: { kind: "fixed", seconds: 30 * 60 },
    durable: false,
  },
  used: (nonce: string) => validateStorageKey(`oauth:connect-used:${nonce}`),
  reset: (flow: string) => validateStorageKey(`oauth:connect-reset:${flow}`),
  retry: (nonce: string) => validateStorageKey(`oauth:request-used:${nonce}`),
  link: (digest: string) => validateStorageKey(`oauth:connect-link:${digest}`),
} as const satisfies Keyed;

/**
 * The last verification of a connector's operator-managed credential:
 * `verification:v1`, holding an outcome class, its time and the vault
 * revision of the save it observed. Payload-free and long-lived; a lost
 * record only makes the operator page say "not verified".
 */
export const verificationKeys = {
  family: {
    name: "verification",
    scope: "connector",
    prefixes: ["verification:v1"],
    version: { number: 1, in: "key" },
    codec: jsonCodec,
    ttl: { kind: "durable" },
    durable: false,
  },
  record: "verification:v1",
} as const satisfies Keyed;

/** A bounded, credential-partitioned downstream protocol verdict, keyed through `secretDigest`. */
export const NEGOTIATION_TTL_SECONDS = 300;
/**
 * A legacy verdict lives longer: a server that upgrades still answers the
 * legacy handshake, and one that stops answering it is renegotiated at once.
 */
export const LEGACY_NEGOTIATION_TTL_SECONDS = 6 * 60 * 60;
export const negotiationKeys = {
  family: {
    name: "negotiation",
    scope: "connector",
    prefixes: ["negotiation:v1:"],
    version: { number: 1, in: "key" },
    codec: jsonCodec,
    ttl: { kind: "fixed", seconds: LEGACY_NEGOTIATION_TTL_SECONDS },
    durable: false,
  },
  verdict: (partitionDigest: string) => validateStorageKey(`negotiation:v1:${partitionDigest}`),
} as const satisfies Keyed;

/** A downstream MRTR round is consumed once before continuation dispatch. */
export const inputRetryKeys = {
  family: {
    name: "downstream-input-retry",
    scope: "connector",
    prefixes: ["input-retry:v1:"],
    version: { number: 1, in: "key" },
    codec: textCodec,
    ttl: { kind: "fixed", seconds: 10 * 60 },
    durable: false,
  },
  used: (nonce: string) => validateStorageKey(`input-retry:v1:${nonce}`),
} as const satisfies Keyed;

/** Retired OAuth names are inspected only to report that fresh consent is required. */
export const retiredOAuthKeys = {
  scan: "oauth:",
  prefixes: [
    "oauth:client",
    "oauth:tokens",
    "oauth:pending",
    "oauth:verifier",
    "oauth:state",
    "oauth:discovery",
    "oauth:generation",
    "oauth:cleanup:",
    "oauth:cleanup-at:",
  ],
} as const;
