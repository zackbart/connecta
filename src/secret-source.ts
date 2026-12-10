import { ConfigError } from "./config-schema.js";

/**
 * Why a source could not produce a value. `refused` and `not_found` are the
 * operator's to fix (`auth_required`); `locked` and `unreachable` may pass on
 * their own (`unavailable`, retryable).
 */
export type SecretSourceFailure = "refused" | "not_found" | "locked" | "unreachable";

/**
 * The typed failure a source throws. Connecta reads only `failure`: the
 * message never reaches an agent, a log, a failure record or the activity
 * history, so it may be as specific as the source likes.
 */
export class SecretSourceError extends Error {
  readonly failure: SecretSourceFailure;
  constructor(failure: SecretSourceFailure, message: string = failure) {
    super(message);
    this.name = "SecretSourceError";
    this.failure = failure;
  }
}

/** A reference's syntax check: the vault it names, or why it is not a reference. */
export type SecretReferenceCheck = { ok: true; vault: string } | { ok: false; reason: string };

/** What one resolution may use: the call's signal, aborted on the deadline as well. */
export interface SecretResolveOptions {
  signal: AbortSignal;
}

/**
 * An external store a credential field can be bound to. Fetch-native with a
 * Promise edge, so the contract runs on Node and Workers; a source that needs
 * Node ships under a Node-only module of its own.
 */
export interface SecretSource {
  /** Deployment-unique, `[a-z0-9_-]`, and stored in each binding: renaming it detaches them. */
  readonly id: string;
  /** What the operator UI calls it. */
  readonly title: string;
  /** The reference scheme, such as `deadbolt`. Several sources may share one. */
  readonly scheme: string;
  /**
   * What this source may resolve: vault names, matched against the vault
   * `check` reports, or reference prefixes ending in `/`, matched against the
   * reference as saved. A reference outside every entry is refused at save
   * and at resolution.
   */
  readonly allow: readonly string[];
  /** The resolution deadline in milliseconds. Default 10000. */
  readonly timeoutMs?: number;
  /**
   * Check a reference's syntax without resolving it. Never throws. Connecta
   * admits only a reference that starts with `<scheme>:` and holds no `%`,
   * `\`, `?`, `#`, control character or `.`/`..` path segment, whatever
   * this reports.
   */
  check(reference: string): SecretReferenceCheck;
  /**
   * Resolve one reference to its value, exactly as stored and without
   * surrounding whitespace: connecta refuses a value that has any. Rejects
   * with a `SecretSourceError` for a known failure, and stops its work when
   * `signal` aborts.
   */
  resolve(reference: string, options: SecretResolveOptions): Promise<string>;
}

/** The deployment's secret sources, by id. */
export type SecretSources = ReadonlyMap<string, SecretSource>;

export const DEFAULT_SECRET_TIMEOUT_MS = 10_000;
const SOURCE_ID = /^[a-z0-9_-]{1,64}$/;
const SCHEME = /^[a-z][a-z0-9+.-]{0,31}$/;

/** Every structural rule a source must meet, with the first broken one's message. */
export function secretSourceProblem(value: unknown): string | undefined {
  if (!value || typeof value !== "object") return "must be a secret source object";
  const source = value as Partial<Record<keyof SecretSource, unknown>>;
  if (typeof source.id !== "string" || !SOURCE_ID.test(source.id)) {
    return "id must be 1-64 lowercase letters, digits, '_' or '-'";
  }
  if (typeof source.title !== "string" || !source.title.trim()) return "title must be a non-empty string";
  if (typeof source.scheme !== "string" || !SCHEME.test(source.scheme)) {
    return "scheme must be a lowercase URI scheme";
  }
  if (
    !Array.isArray(source.allow) ||
    source.allow.length === 0 ||
    !source.allow.every((entry) => typeof entry === "string" && entry.trim() === entry && entry.length > 0)
  ) {
    return "allow must list at least one vault or reference prefix";
  }
  const scheme = source.scheme;
  if ((source.allow as string[]).some((entry) => entry.endsWith("/") && !entry.startsWith(`${scheme}:`))) {
    return `allow prefixes must start with "${scheme}:"`;
  }
  if (
    source.timeoutMs !== undefined &&
    (typeof source.timeoutMs !== "number" || !Number.isInteger(source.timeoutMs) || source.timeoutMs < 1)
  ) {
    return "timeoutMs must be a positive whole number of milliseconds";
  }
  if (typeof source.check !== "function" || typeof source.resolve !== "function") {
    return "must implement check and resolve";
  }
  return undefined;
}

export function assertSecretSources(sources: readonly SecretSource[] | undefined): void {
  const ids = new Set<string>();
  for (const [index, source] of (sources ?? []).entries()) {
    const problem = secretSourceProblem(source);
    if (problem) throw new ConfigError(`ConnectaConfig.secretSources[${index}] ${problem}.`);
    if (ids.has(source.id)) {
      throw new ConfigError(`ConnectaConfig.secretSources[${index}] repeats the source id "${source.id}".`);
    }
    ids.add(source.id);
  }
}

const UNSAFE_REFERENCE_CHARACTERS = new Set(["%", "\\", "?", "#"]);

function unsafeReference(reference: string): boolean {
  for (const character of reference) {
    const code = character.charCodeAt(0);
    if (code < 0x20 || code === 0x7f || UNSAFE_REFERENCE_CHARACTERS.has(character)) return true;
  }
  return false;
}

/** A reference's verdict before any store is asked: its syntax, then the allowlist. */
export function admitReference(source: SecretSource, reference: string): "ok" | "invalid" | "outside_allowlist" {
  if (
    !reference.startsWith(`${source.scheme}:`) ||
    unsafeReference(reference) ||
    reference.split("/").some((segment) => segment === "." || segment === "..")
  ) {
    return "invalid";
  }
  let checked: SecretReferenceCheck;
  try {
    checked = source.check(reference);
  } catch {
    return "invalid";
  }
  if (!checked?.ok || typeof checked.vault !== "string") return "invalid";
  const allowed = source.allow.some((entry) =>
    entry.endsWith("/") ? reference.startsWith(entry) : entry === checked.vault,
  );
  return allowed ? "ok" : "outside_allowlist";
}
