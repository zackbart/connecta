import { Effect } from "effect";
import type { StoredCredential } from "./credential-reads.js";
import { ConnectorCallError } from "./errors.js";
import { withDeadlineEffect } from "./runtime/run.js";
import { runEdge } from "./runtime/run.js";
import {
  admitReference,
  DEFAULT_SECRET_TIMEOUT_MS,
  SecretSourceError,
  type SecretSource,
  type SecretSourceFailure,
  type SecretSources,
} from "./secret-source.js";
import { MIN_SECRET_LENGTH } from "./sent-secrets.js";
import type { ConnectorCredentialValues } from "./types.js";

export function secretSourceMap(sources: readonly SecretSource[] | undefined): SecretSources {
  return new Map((sources ?? []).map((source) => [source.id, source]));
}

/** One request's resolutions, by source and reference; released with the request object. */
const memos = new WeakMap<object, Map<string, Promise<string>>>();

class DeadlineExceeded extends Error {}

type Failure = SecretSourceFailure | "timeout" | "cancelled" | "invalid" | "outside_allowlist" | "empty" | "short";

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

function sourceFailure(error: unknown, signal: AbortSignal): Failure {
  if (error instanceof DeadlineExceeded) return "timeout";
  if (error instanceof SecretSourceError) return error.failure;
  return signal.aborted ? "cancelled" : "unreachable";
}

function resolveOne(
  memo: Map<string, Promise<string>>,
  source: SecretSource,
  reference: string,
  signal: AbortSignal,
): Promise<string> {
  const key = `${source.id}\n${reference}`;
  const known = memo.get(key);
  if (known) return known;
  const timeoutError = new DeadlineExceeded();
  const pending = runEdge(
    withDeadlineEffect(
      (deadline) =>
        Effect.tryPromise({
          try: () => source.resolve(reference, { signal: deadline }),
          catch: (error) => error,
        }),
      { signal, timeoutMs: source.timeoutMs ?? DEFAULT_SECRET_TIMEOUT_MS, timeoutError },
    ),
  );
  memo.set(key, pending);
  pending.catch(() => {
    if (signal.aborted && memo.get(key) === pending) memo.delete(key);
  });
  return pending;
}

/**
 * The credential a call sends: stored values with every binding resolved
 * through `sources`, each reference at most once per `request`. Fails only
 * with a ConnectorCallError, whose text names the source and field and never
 * the reference or anything the source said.
 */
export function resolveCredential(
  sources: SecretSources | undefined,
  stored: StoredCredential,
  options: { request: object; signal?: AbortSignal | undefined; personal: boolean },
): Effect.Effect<ConnectorCredentialValues, ConnectorCallError> {
  const bound = Object.entries(stored.bindings);
  if (bound.length === 0) return Effect.succeed(stored.values);
  return Effect.gen(function* () {
    if (options.personal) {
      return yield* Effect.fail(
        new ConnectorCallError(
          "auth_required",
          "A personal credential cannot be read from a secret source. Replace the credential with values.",
          { retryable: false },
        ),
      );
    }
    let memo = memos.get(options.request);
    if (!memo) memos.set(options.request, (memo = new Map()));
    const resolved: ConnectorCredentialValues = { ...stored.values };
    for (const [field, binding] of bound) {
      const source = sources?.get(binding.source);
      if (!source) {
        return yield* Effect.fail(
          new ConnectorCallError(
            "auth_required",
            `Credential field "${field}" is bound to secret source "${binding.source}", which this deployment does not configure. An operator must configure that source or replace the reference.`,
            { retryable: false },
          ),
        );
      }
      const admitted = admitReference(source, binding.reference);
      if (admitted !== "ok") return yield* Effect.fail(failure(source, field, admitted));
      const shared = memo;
      const value = yield* Effect.tryPromise({
        try: (interrupted) => {
          const signal = options.signal ? AbortSignal.any([options.signal, interrupted]) : interrupted;
          return resolveOne(shared, source, binding.reference, signal).catch((error: unknown) => {
            throw failure(source, field, sourceFailure(error, signal));
          });
        },
        catch: (error) => (error instanceof ConnectorCallError ? error : failure(source, field, "unreachable")),
      });
      if (typeof value !== "string" || !value.trim()) return yield* Effect.fail(failure(source, field, "empty"));
      if (value.length < MIN_SECRET_LENGTH) return yield* Effect.fail(failure(source, field, "short"));
      resolved[field] = value;
    }
    return resolved;
  });
}
