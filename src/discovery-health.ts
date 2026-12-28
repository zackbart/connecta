import { Effect } from "effect";
import { STALE_DISCOVERY_MS } from "./catalog-cache.js";
import { healthAddress } from "./connector-health.js";
export { bindDiscoveryEndpoint } from "./connector-health.js";
import { classificationCode, classifyCallError, type ClassificationCode } from "./errors.js";
import { failureRecord, logFailure } from "./operator-record.js";
import type { RegistryView } from "./registry.js";
import { causeError } from "./runtime/run.js";
import { Storage } from "./runtime/services.js";
import { forwardsPrincipal } from "./request-principal.js";
import { storageCompareAndSet, storageGetMany, storageList } from "./runtime/storage.js";
import { type StorageKey, connectorHealthKeys, CONNECTOR_HEALTH_LINGER_MS } from "./storage/keys.js";
import type { Connector, KVStorage, Logger } from "./types.js";

const DISCOVERY_RETRY_MS = 60_000;

const SLOW_FAILURE_MS = 1_000;

const SLOW_SIGN_IN_REFUSAL_MS = 250;

const SIGN_IN_CODES: ReadonlySet<string> = new Set(["auth_required", "downstream_oauth_required"]);

export const needsSignIn = (code: string): boolean => SIGN_IN_CODES.has(code);

const keepsSignIn = (connector: Connector): boolean =>
  Boolean(connector.startAuth ?? connector.credential) && !connector.forwardCaller && !forwardsPrincipal(connector);

/** One connector's record in one owner partition, as this request read it. */
export interface HealthSlot {
  readonly storage: KVStorage;
  readonly key: StorageKey;
  readonly logger: Logger;
  /** The generation the record must carry to count. */
  readonly generation: string | null;
  /** The stored value this request last saw or wrote; null when absent. */
  raw: string | null;
  readonly signInKeptHere?: boolean;
  claimed?: boolean;
}

/**
 * What discovery does with one connector: skip it until `skip.retryAt`, or
 * probe it and settle `slot`. A verdict without a slot has no record to keep.
 */
export interface HealthVerdict {
  readonly slot?: HealthSlot;
  /** `refresh`: no failure was seen; another request leased the record to refresh an expired catalog. */
  readonly skip?: {
    readonly code: ClassificationCode;
    readonly retryAt: number;
    readonly refresh?: true;
    readonly downstreamWait?: true;
  };
  /** The last failure on record, kept for as long as a stale listing lasts. It never holds a probe back. */
  readonly failure?: { readonly code: ClassificationCode; readonly observedAt: number };
  /** This request's settlement wrote the record it describes, so only it may follow up with a refresh. */
  readonly recorded?: boolean;
}

interface HealthFact {
  v: 1;
  code: ClassificationCode;
  observedAt: number;
  retryAt: number;
  generation: string | null;
  refresh?: true;
  failed?: true;
  downstreamWait?: true;
}

const NEVER_SKIPPED = 0;

const failureOf = (fact: HealthFact) =>
  !needsSignIn(fact.code) && (fact.failed || !fact.refresh)
    ? { code: fact.code, observedAt: fact.observedAt }
    : undefined;

const holdsBack = (fact: HealthFact) => !fact.failed || fact.retryAt + CONNECTOR_HEALTH_LINGER_MS > Date.now();

function parseFact(raw: string | null): HealthFact | undefined {
  if (raw === null) return undefined;
  try {
    const value = JSON.parse(raw) as Partial<HealthFact>;
    const code = classificationCode(value.code);
    if (
      value.v !== 1 ||
      !code ||
      !Number.isFinite(value.observedAt) ||
      !Number.isFinite(value.retryAt) ||
      !(value.generation === null || typeof value.generation === "string")
    )
      return undefined;
    return {
      v: 1,
      code,
      observedAt: value.observedAt!,
      retryAt: value.retryAt!,
      generation: value.generation,
      ...(value.refresh === true ? { refresh: true as const } : {}),
      ...(value.failed === true ? { failed: true as const } : {}),
      ...(value.downstreamWait === true ? { downstreamWait: true as const } : {}),
    };
  } catch {
    return undefined;
  }
}

function encodeFact(fact: HealthFact): { raw: string; expiresAtMs: number } {
  const heldUntil = fact.retryAt + CONNECTOR_HEALTH_LINGER_MS;
  return {
    raw: JSON.stringify(fact),
    expiresAtMs: Math.ceil(fact.failed ? Math.max(heldUntil, fact.observedAt + STALE_DISCOVERY_MS) : heldUntil),
  };
}

/**
 * Each connector's verdict for this discovery, in `ids` order. With `skip`, a
 * record of the current generation comes back as `skip`: current until its
 * `retryAt`, claimable at dispatch once that has passed. Without `skip` every
 * connector is probed and the slot only settles the record afterwards. A
 * storage failure is a probe with no slot: health never fails discovery.
 */
export function readDiscoveryHealth(
  registry: RegistryView,
  ids: readonly string[],
  baseUrl: string,
  requestScope: object,
  options: { skip: boolean },
): Effect.Effect<HealthVerdict[]> {
  return Effect.gen(function* () {
    const addresses = yield* Effect.forEach(
      ids,
      (id) =>
        registry.getConnector(id)?.staticTools
          ? Effect.succeed(undefined)
          : healthAddress(registry, id, baseUrl, requestScope),
      {
        concurrency: "unbounded",
      },
    );
    const verdicts: HealthVerdict[] = ids.map(() => ({}));
    const stores = new Map<KVStorage, number[]>();
    addresses.forEach((address, index) => {
      if (!address) return;
      const indexes = stores.get(address.storage) ?? [];
      indexes.push(index);
      stores.set(address.storage, indexes);
    });
    for (const [storage, indexes] of stores) {
      const keys = indexes.flatMap((index) => [
        connectorHealthKeys.discovery(ids[index]!, addresses[index]!.digest),
        addresses[index]!.generationKey,
      ]);
      const values = yield* storageGetMany(keys).pipe(
        Effect.provideService(Storage, storage),
        Effect.catchCause((cause) =>
          Effect.sync(() => {
            const first = addresses[indexes[0]!]!;
            logFailure(first.logger, "discovery health read failed", failureRecord({}, causeError(cause)));
            return undefined;
          }),
        ),
      );
      if (!values) continue;
      for (const [position, index] of indexes.entries()) {
        const address = addresses[index]!;
        const slot: HealthSlot = {
          storage,
          key: keys[position * 2]!,
          logger: address.logger,
          generation: values[position * 2 + 1] ?? null,
          raw: values[position * 2] ?? null,
          signInKeptHere: keepsSignIn(registry.getConnector(ids[index]!)!),
        };
        const fact = parseFact(slot.raw);
        const failure = fact && failureOf(fact);
        verdicts[index] =
          !options.skip || !fact || fact.generation !== slot.generation
            ? { slot }
            : !holdsBack(fact)
              ? { slot, ...(failure ? { failure } : {}) }
              : {
                  slot,
                  ...(failure ? { failure } : {}),
                  skip: {
                    code: fact.code,
                    retryAt: fact.retryAt,
                    ...(fact.refresh ? { refresh: true as const } : {}),
                    ...(fact.downstreamWait &&
                    fact.retryAt - fact.observedAt <= DISCOVERY_RETRY_MS &&
                    fact.retryAt - Date.now() <= DISCOVERY_RETRY_MS
                      ? { downstreamWait: true as const }
                      : {}),
                  },
                };
      }
    }
    return verdicts;
  });
}

/**
 * Claim the probe of a record whose retry time has passed, as the probe is
 * dispatched: one compare-and-set against the record this request read, with
 * a lease to the absolute time `leaseUntil`, past the claimant's whole
 * discovery budget. Others keep skipping until the lease lapses or the probe
 * settles. An absent record, or one of an older catalog generation, is
 * claimed by replacing it with a lease of the current generation, which every
 * reader honours. With `refresh` the lease says a refresh holds it, so others
 * report the connector as not asked rather than failed. False when another
 * request holds it, or the record changed.
 */
export function claimDiscoveryProbe(
  slot: HealthSlot,
  leaseUntil: number,
  options: { refresh?: boolean } = {},
): Effect.Effect<boolean> {
  return Effect.suspend(() => {
    const held = slot.raw === null ? undefined : parseFact(slot.raw);
    if (slot.raw !== null && !held) return Effect.succeed(false);
    const fact: HealthFact =
      held && held.generation === slot.generation
        ? {
            v: 1,
            code: held.code,
            observedAt: held.observedAt,
            retryAt: held.retryAt,
            generation: held.generation,
            ...(held.refresh || options.refresh ? { refresh: true as const } : {}),
            ...(options.refresh && failureOf(held) ? { failed: true as const } : {}),
          }
        : {
            v: 1,
            code: "timeout",
            observedAt: Date.now(),
            retryAt: leaseUntil,
            generation: slot.generation,
            ...(options.refresh ? { refresh: true as const } : {}),
          };
    const claim = encodeFact({ ...fact, retryAt: leaseUntil });
    return storageCompareAndSet(slot.key, slot.raw, claim.raw, { expiresAtMs: claim.expiresAtMs }).pipe(
      Effect.provideService(Storage, slot.storage),
      Effect.map((claimed) => {
        if (claimed) {
          slot.raw = claim.raw;
          slot.claimed = true;
        }
        return claimed;
      }),
      Effect.catchCause(() => Effect.succeed(false)),
    );
  });
}

export function forgetSignInSkips(storage: KVStorage, connectorId: string, logger: Logger): Effect.Effect<void> {
  return Effect.gen(function* () {
    const keys = yield* storageList(connectorHealthKeys.prefix(connectorId));
    const values = yield* storageGetMany(keys);
    yield* Effect.forEach(
      keys,
      (key, index) => {
        const raw = values[index] ?? null;
        const fact = parseFact(raw);
        return fact && needsSignIn(fact.code) ? storageCompareAndSet(key, raw, null) : Effect.void;
      },
      { discard: true },
    );
  }).pipe(
    Effect.provideService(Storage, storage),
    Effect.catchCause((cause) =>
      Effect.sync(() => logFailure(logger, "discovery health write failed", failureRecord({}, causeError(cause)))),
    ),
  );
}

const REACHABLE_CODES: ReadonlySet<string> = new Set([...SIGN_IN_CODES, "provider_permission_denied"]);

/**
 * Settle one probed connector's record. `ok` and an auth failure clear a
 * record this request saw; a recordable failure, or a slow refusal of a
 * sign-in Connecta stores, writes a fresh one. A cancelled or budget-cut probe
 * passes `undefined` and leaves the record as it is, so a claim it held lapses
 * on its own. With `refresh`, any other failure is recorded too, without a wait.
 */
export function settleDiscoveryHealth(
  slot: HealthSlot,
  outcome:
    | { readonly ok: true }
    | { readonly ok: false; readonly failure: unknown; readonly timedOut: boolean; readonly elapsedMs: number },
  options: { refresh?: boolean } = {},
): Effect.Effect<HealthVerdict> {
  return Effect.suspend((): Effect.Effect<HealthVerdict> => {
    let fact: HealthFact | undefined;
    if (!outcome.ok) {
      const classified = outcome.timedOut ? undefined : classifyCallError(outcome.failure, "catalog_lookup_failed");
      const code = outcome.timedOut ? "timeout" : classificationCode(classified!.code);
      if (code && needsSignIn(code) && slot.signInKeptHere && outcome.elapsedMs >= SLOW_SIGN_IN_REFUSAL_MS) {
        const now = Date.now();
        fact = { v: 1, code, observedAt: now, retryAt: now + DISCOVERY_RETRY_MS, generation: slot.generation };
      } else if (classified && REACHABLE_CODES.has(classified.code)) {
        fact = undefined;
      } else if (
        code &&
        (outcome.timedOut ||
          (classified!.retryable && (outcome.elapsedMs >= SLOW_FAILURE_MS || classified!.retryAfterMs !== undefined)))
      ) {
        const now = Date.now();
        const window =
          classified?.retryAfterMs !== undefined
            ? Math.min(DISCOVERY_RETRY_MS, Math.max(1_000, classified.retryAfterMs))
            : DISCOVERY_RETRY_MS;
        fact = {
          v: 1,
          code,
          observedAt: now,
          retryAt: now + window,
          generation: slot.generation,
          ...(options.refresh ? { failed: true as const } : {}),
          ...(classified?.retryAfterMs !== undefined ? { downstreamWait: true as const } : {}),
        };
      } else if (code && options.refresh) {
        fact = {
          v: 1,
          code,
          observedAt: Date.now(),
          retryAt: NEVER_SKIPPED,
          generation: slot.generation,
          failed: true,
        };
      } else if (!slot.claimed) {
        return Effect.succeed({ slot });
      }
    }
    slot.claimed = false;
    if (!fact) {
      if (slot.raw === null) return Effect.succeed({ slot });
      return storageCompareAndSet(slot.key, slot.raw, null).pipe(
        Effect.provideService(Storage, slot.storage),
        Effect.map((cleared) => {
          if (cleared) slot.raw = null;
          return { slot };
        }),
        Effect.catchCause((cause) =>
          Effect.sync(() => {
            logFailure(slot.logger, "discovery health write failed", failureRecord({}, causeError(cause)));
            return { slot };
          }),
        ),
      );
    }
    const encoded = encodeFact(fact);
    const skip = {
      code: fact.code,
      retryAt: fact.retryAt,
      ...(fact.downstreamWait ? { downstreamWait: true as const } : {}),
    };
    return storageCompareAndSet(slot.key, slot.raw, encoded.raw, { expiresAtMs: encoded.expiresAtMs }).pipe(
      Effect.provideService(Storage, slot.storage),
      Effect.map((recorded) => {
        if (recorded) slot.raw = encoded.raw;
        return { slot, skip, recorded };
      }),
      Effect.catchCause((cause) =>
        Effect.sync(() => {
          logFailure(slot.logger, "discovery health write failed", failureRecord({}, causeError(cause)));
          return { slot, skip };
        }),
      ),
    );
  });
}
