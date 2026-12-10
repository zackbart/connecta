import { Context, Effect } from "effect";
import type { KVStorage, Logger as LoggerShape } from "../types.js";
import { runEdge } from "./run.js";
import { getNativeStorage } from "./native-storage.js";
import { Logger, Storage } from "./services.js";

/** Read one key; null when absent. */
export function storageGet(key: string): Effect.Effect<string | null, unknown, Storage> {
  return Storage.use(
    (storage) =>
      getNativeStorage(storage)?.get(key) ??
      Effect.tryPromise({
        try: () => Promise.resolve(storage.get(key)),
        catch: (error) => error,
      }),
  );
}

/**
 * Read several keys, in one round trip when the store can; otherwise one
 * `get` after another. Values come back in `keys` order.
 */
export function storageGetMany(keys: readonly string[]): Effect.Effect<(string | null)[], unknown, Storage> {
  return Storage.use((storage) => {
    const native = getNativeStorage(storage);
    if (native?.getMany) return native.getMany(keys);
    return Effect.forEach(keys, (key) => storageGet(key).pipe(Effect.provideService(Storage, storage)));
  });
}

/** Write one key, with the adapter's optional TTL. */
export function storageSet(
  key: string,
  value: string,
  options?: Parameters<KVStorage["set"]>[2],
): Effect.Effect<void, unknown, Storage> {
  return Storage.use(
    (storage) =>
      getNativeStorage(storage)?.set(key, value, options) ??
      Effect.tryPromise({
        try: () => Promise.resolve(storage.set(key, value, options)),
        catch: (error) => error,
      }),
  );
}

/** Delete one key. */
export function storageDelete(key: string): Effect.Effect<void, unknown, Storage> {
  return Storage.use(
    (storage) =>
      getNativeStorage(storage)?.delete(key) ??
      Effect.tryPromise({
        try: () => Promise.resolve(storage.delete(key)),
        catch: (error) => error,
      }),
  );
}

/** Atomic compare-and-set of one key, as `KVStorage.compareAndSet`. */
export function storageCompareAndSet(
  key: string,
  expected: string | null,
  next: string | null,
  options?: Parameters<KVStorage["set"]>[2],
): Effect.Effect<boolean, unknown, Storage> {
  return Storage.use(
    (storage) =>
      getNativeStorage(storage)?.compareAndSet(key, expected, next, options) ??
      Effect.tryPromise({
        try: () => Promise.resolve(storage.compareAndSet(key, expected, next, options)),
        catch: (error) => error,
      }),
  );
}

/** List keys under one literal prefix, preserving the adapter's ordering. */
export function storageList(prefix: string): Effect.Effect<string[], unknown, Storage> {
  return Storage.use(
    (storage) =>
      getNativeStorage(storage)?.list(prefix) ??
      Effect.tryPromise({
        try: () => Promise.resolve(storage.list(prefix)),
        catch: (error) => error,
      }),
  );
}

interface Partition {
  readonly storage: KVStorage;
  readonly logger: LoggerShape;
}

const partitions = new WeakMap<Partition, Context.Context<Storage | Logger>>();

function partitionContext(partition: Partition): Context.Context<Storage | Logger> {
  let context = partitions.get(partition);
  if (!context) {
    context = Context.make(Storage, partition.storage).pipe(Context.add(Logger, partition.logger));
    partitions.set(partition, context);
  }
  return context;
}

/**
 * Run a registry program against the registry's own storage and logger, at a
 * Promise boundary. Resolves and rejects as runEdge does: the original error,
 * never a wrapper.
 */
export function runOnPartition<A, E>(effect: Effect.Effect<A, E, Storage | Logger>, partition: Partition): Promise<A> {
  return runEdge(Effect.provideContext(effect, partitionContext(partition)));
}
