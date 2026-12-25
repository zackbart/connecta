import { Duration, Effect } from "effect";
import { isAgentName } from "./agent-identity.js";
import { agentObservationKeys } from "./storage/keys.js";
import { Storage } from "./runtime/services.js";
import { storageCompareAndSet, storageGet, storageGetMany } from "./runtime/storage.js";
import { getNativeStorage } from "./runtime/native-storage.js";
import { physicalStorageAddress } from "./runtime/request-reads.js";
import type { KVStorage } from "./types.js";

const OBSERVATION_TIMEOUT_MS = 500;
const OBSERVATION_FRESHNESS_MS = 60_000;
const observedUntil = new WeakMap<object, Map<string, number>>();
const MAX_OBSERVED_AGENTS = 256;

function timestamp(raw: string | null): string | null {
  if (!raw || raw.length !== 24) return null;
  const value = Date.parse(raw);
  return Number.isFinite(value) && new Date(value).toISOString() === raw ? raw : null;
}

export function readAgentAdmission(storage: KVStorage, name: string): Effect.Effect<string | null, unknown> {
  return storageGet(agentObservationKeys.agent(name)).pipe(
    Effect.map(timestamp),
    Effect.provideService(Storage, storage),
  );
}

export function readAgentAdmissions(
  storage: KVStorage,
  names: readonly string[],
  concurrency: number,
  found: (name: string, at: string) => void,
): Effect.Effect<void, unknown> {
  const report = (name: string, raw: string | null) => {
    const at = timestamp(raw);
    if (at) found(name, at);
  };
  const each = Effect.forEach(
    names,
    (name) =>
      readAgentAdmission(storage, name).pipe(
        Effect.catch(() => Effect.succeed(null)),
        Effect.map((at) => report(name, at)),
      ),
    { concurrency, discard: true },
  );
  if (!getNativeStorage(storage)?.getMany) return each;
  return storageGetMany(names.map((name) => agentObservationKeys.agent(name))).pipe(
    Effect.map((values) => names.forEach((name, index) => report(name, values[index] ?? null))),
    Effect.provideService(Storage, storage),
    Effect.catch(() => each),
  );
}

/** Best effort, at most two CAS attempts, at most once per minute.
 * The smaller of the probe deadline and 500 ms bounds this observation.
 * Typed storage failures/timeouts are observations lost, not auth
 * refusals. Interruption remains interruption, including its original reason.
 */
export function observeAgentAdmission(
  storage: KVStorage,
  name: string,
  at: string,
  timeoutMs: number,
): Effect.Effect<void> {
  if (!storage.compareAndSet || !isAgentName(name) || !timestamp(at)) return Effect.void;
  return Effect.gen(function* () {
    const key = agentObservationKeys.agent(name);
    const address = physicalStorageAddress(storage, key) ?? { store: storage, key };
    const now = Date.parse(at);
    let observations = observedUntil.get(address.store);
    if (!observations) observedUntil.set(address.store, (observations = new Map()));
    if ((observations.get(address.key) ?? -Infinity) > now) return;
    const remember = (seen: number) => {
      const until = Math.min(seen + OBSERVATION_FRESHNESS_MS, now + OBSERVATION_FRESHNESS_MS);
      if (!observations.has(address.key) && observations.size >= MAX_OBSERVED_AGENTS)
        observations.delete(observations.keys().next().value!);
      observations.set(address.key, Math.max(observations.get(address.key) ?? -Infinity, until));
    };
    for (let attempt = 0; attempt < 2; attempt++) {
      const previous = yield* storageGet(key);
      const seen = timestamp(previous);
      if (seen && now - Date.parse(seen) < OBSERVATION_FRESHNESS_MS) {
        remember(Date.parse(seen));
        return;
      }
      if (yield* storageCompareAndSet(key, previous, at)) {
        remember(now);
        return;
      }
    }
  }).pipe(
    Effect.provideService(Storage, storage),
    Effect.catchDefect((error) => Effect.fail(error)),
    Effect.catch(() => Effect.void),
    Effect.timeoutOption(Duration.millis(Math.min(timeoutMs, OBSERVATION_TIMEOUT_MS))),
    Effect.asVoid,
  );
}
