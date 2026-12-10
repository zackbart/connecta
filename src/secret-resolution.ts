import { Effect } from "effect";
import type { CredentialBinding } from "./credential-contract.js";
import type { StoredCredential } from "./credential-reads.js";
import { ConnectorCallError } from "./errors.js";
import { requestOwner } from "./runtime/request-scope.js";
import { runEdge, withDeadlineEffect } from "./runtime/run.js";
import {
  admitReference,
  DEFAULT_SECRET_TIMEOUT_MS,
  SecretSourceError,
  type SecretSource,
  type SecretSourceFailure,
  type SecretSources,
} from "./secret-source.js";
import { MIN_SECRET_LENGTH } from "./sent-secrets.js";
import type { ConnectorCredentialConfig, ConnectorCredentialValues } from "./types.js";

export function secretSourceMap(sources: readonly SecretSource[] | undefined): SecretSources {
  return new Map((sources ?? []).map((source) => [source.id, source]));
}

/** One request's resolutions, by source and reference; released with the request object. */
const memos = new WeakMap<object, Map<string, SharedResolution>>();

class DeadlineExceeded extends Error {}

type Failure =
  | SecretSourceFailure
  | "timeout"
  | "cancelled"
  | "invalid"
  | "outside_allowlist"
  | "empty"
  | "short"
  | "padded";

class ResolutionFailed extends Error {
  constructor(readonly kind: Failure) {
    super(kind);
  }
}

/**
 * One reference's resolution, shared by every reader in the request. It
 * belongs to no reader: it stops only when the request ends, its deadline
 * passes, or the last reader leaves before it settles. It never restarts.
 */
interface SharedResolution {
  readonly value: Promise<string>;
  readonly stop: AbortController;
  readers: number;
  settled: boolean;
}

function failure(source: SecretSource, field: string, kind: Failure): ConnectorCallError {
  const name = `Secret source "${source.title}"`;
  const bound = `credential field "${field}"`;
  switch (kind) {
    case "invalid":
    case "outside_allowlist":
      return new ConnectorCallError(
        "auth_required",
        `${name} does not allow the reference bound to ${bound}. An operator must replace the reference.`,
        { retryable: false },
      );
    case "refused":
    case "not_found":
      return new ConnectorCallError(
        "auth_required",
        `${name} refused the reference bound to ${bound}. An operator must fix the entry or replace the reference.`,
        { retryable: false },
      );
    case "empty":
      return new ConnectorCallError("auth_required", `${name} returned no value for ${bound}.`, { retryable: false });
    case "short":
      return new ConnectorCallError(
        "auth_required",
        `${name} returned a value shorter than ${MIN_SECRET_LENGTH} characters for ${bound}, which cannot be redacted. An operator must bind a longer secret.`,
        { retryable: false },
      );
    case "padded":
      return new ConnectorCallError(
        "auth_required",
        `${name} returned a value with leading or trailing whitespace for ${bound}. An operator must remove it from the entry.`,
        { retryable: false },
      );
    case "locked":
      return new ConnectorCallError("unavailable", `${name} is locked, so ${bound} could not be read.`, {
        retryable: true,
      });
    case "timeout":
      return new ConnectorCallError("unavailable", `${name} did not answer for ${bound} before its deadline.`, {
        retryable: true,
      });
    case "cancelled":
      return new ConnectorCallError("unavailable", `Reading ${bound} from ${name} was cancelled.`, {
        retryable: true,
      });
    case "unreachable":
      return new ConnectorCallError("unavailable", `${name} could not be reached for ${bound}.`, { retryable: true });
  }
}

function startResolution(request: object, source: SecretSource, reference: string): SharedResolution {
  const stop = new AbortController();
  const signal = AbortSignal.any([stop.signal, requestOwner(request).controller.signal]);
  const timeoutError = new DeadlineExceeded();
  const value = runEdge(
    withDeadlineEffect(
      (deadline) =>
        Effect.tryPromise({
          try: () => source.resolve(reference, { signal: deadline }),
          catch: (error) => error,
        }),
      { signal, timeoutMs: source.timeoutMs ?? DEFAULT_SECRET_TIMEOUT_MS, timeoutError },
    ),
  ).catch((error: unknown) => {
    throw new ResolutionFailed(
      error instanceof DeadlineExceeded
        ? "timeout"
        : signal.aborted
          ? "cancelled"
          : error instanceof SecretSourceError
            ? error.failure
            : "unreachable",
    );
  });
  const shared: SharedResolution = { value, stop, readers: 0, settled: false };
  const settle = () => void (shared.settled = true);
  value.then(settle, settle);
  return shared;
}

/** Wait on the request's one resolution of `reference`; `signal` stops only this reader's wait. */
function readResolution(
  memo: Map<string, SharedResolution>,
  request: object,
  source: SecretSource,
  reference: string,
  signal: AbortSignal,
): Promise<string> {
  if (signal.aborted) return Promise.reject(new ResolutionFailed("cancelled"));
  const key = `${source.id}\n${reference}`;
  let shared = memo.get(key);
  if (!shared) memo.set(key, (shared = startResolution(request, source, reference)));
  const resolution = shared;
  resolution.readers++;
  return new Promise<string>((resolve, reject) => {
    let left = false;
    const leave = () => {
      if (left) return false;
      left = true;
      signal.removeEventListener("abort", abandon);
      resolution.readers--;
      return true;
    };
    const abandon = () => {
      if (!leave()) return;
      if (resolution.readers === 0 && !resolution.settled) resolution.stop.abort();
      reject(new ResolutionFailed("cancelled"));
    };
    signal.addEventListener("abort", abandon, { once: true });
    resolution.value.then(
      (value) => leave() && resolve(value),
      (error: unknown) => leave() && reject(error),
    );
  });
}

function declaredFields(config: ConnectorCredentialConfig): ReadonlySet<string> {
  return new Set(config.fields?.length ? config.fields.map((field) => field.name) : ["value"]);
}

/** The declared fields' bindings: a stale one for a field no longer declared is never resolved. */
function declaredBindings(stored: StoredCredential, config: ConnectorCredentialConfig): [string, CredentialBinding][] {
  const declared = declaredFields(config);
  return Object.entries(stored.bindings).filter(([field]) => declared.has(field));
}

/**
 * Why `stored` cannot be resolved, found without asking any source: a
 * personal credential holding a binding, or a declared field bound to a
 * source this deployment no longer configures or whose syntax or allowlist
 * no longer admits the reference. Only an `operator` reading names a removed
 * source's id.
 */
export function unresolvableBinding(
  sources: SecretSources | undefined,
  stored: StoredCredential,
  options: { config: ConnectorCredentialConfig; personal: boolean; operator?: boolean },
): ConnectorCallError | undefined {
  const bound = declaredBindings(stored, options.config);
  if (bound.length === 0) return undefined;
  if (options.personal) {
    return new ConnectorCallError(
      "auth_required",
      "A personal credential cannot be read from a secret source. Replace the credential with values.",
      { retryable: false },
    );
  }
  for (const [field, binding] of bound) {
    const source = sources?.get(binding.source);
    if (!source) {
      return new ConnectorCallError(
        "auth_required",
        options.operator
          ? `Credential field "${field}" is bound to secret source "${binding.source}", which this deployment does not configure. An operator must configure that source or replace the reference.`
          : `Credential field "${field}" is bound to a secret source this deployment does not configure. An operator must configure that source or replace the reference.`,
        { retryable: false },
      );
    }
    const admitted = admitReference(source, binding.reference);
    if (admitted !== "ok") return failure(source, field, admitted);
  }
  return undefined;
}

/**
 * The credential a call sends: stored values with every declared field's
 * binding resolved through `sources`, each reference at most once per
 * `request`. Fails only with a ConnectorCallError, whose text names the
 * source and field and never the reference or anything the source said.
 */
export function resolveCredential(
  sources: SecretSources | undefined,
  stored: StoredCredential,
  options: {
    request: object;
    signal?: AbortSignal | undefined;
    personal: boolean;
    config: ConnectorCredentialConfig;
  },
): Effect.Effect<ConnectorCredentialValues, ConnectorCallError> {
  const bound = declaredBindings(stored, options.config);
  if (bound.length === 0) return Effect.succeed(stored.values);
  return Effect.gen(function* () {
    const refused = unresolvableBinding(sources, stored, options);
    if (refused) return yield* Effect.fail(refused);
    let memo = memos.get(options.request);
    if (!memo) memos.set(options.request, (memo = new Map()));
    const shared = memo;
    const resolved: ConnectorCredentialValues = { ...stored.values };
    for (const [field, binding] of bound) {
      const source = sources!.get(binding.source)!;
      const value = yield* Effect.tryPromise({
        try: (interrupted) =>
          readResolution(
            shared,
            options.request,
            source,
            binding.reference,
            options.signal ? AbortSignal.any([options.signal, interrupted]) : interrupted,
          ),
        catch: (error) => failure(source, field, error instanceof ResolutionFailed ? error.kind : "unreachable"),
      });
      if (typeof value !== "string" || !value.trim()) return yield* Effect.fail(failure(source, field, "empty"));
      if (value.trim() !== value) return yield* Effect.fail(failure(source, field, "padded"));
      if (value.length < MIN_SECRET_LENGTH) return yield* Effect.fail(failure(source, field, "short"));
      resolved[field] = value;
    }
    return resolved;
  });
}
