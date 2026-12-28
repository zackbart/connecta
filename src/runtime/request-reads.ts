import type { TimingTrace } from "../timing-trace.js";
import { utf8Length } from "../bytes.js";
import { Effect } from "effect";
import { getNativeStorage } from "./native-storage.js";
import { runEdge } from "./run.js";
import type { KVStorage } from "../types.js";

/** One physical store's identity. */
export type StoreIdentity = object;

type StorageMethods = Pick<KVStorage, "get" | "set" | "delete" | "list" | "compareAndSet">;
type Layer = { root: StoreIdentity } | { storage: KVStorage; prefix: string };
const roots = new WeakMap<StoreIdentity, KVStorage>();
const observed = new WeakMap<KVStorage, { own: StorageMethods; layer: Layer }>();
const open = new WeakMap<StoreIdentity, Set<WeakRef<RequestReads>>>();

function eachOpen(store: StoreIdentity, visit: (memo: RequestReads) => void): void {
  const memos = open.get(store);
  if (!memos) return;
  for (const ref of memos) {
    const memo = ref.deref();
    if (memo) visit(memo);
    else memos.delete(ref);
  }
}

function pruneCollected(store: StoreIdentity): void {
  eachOpen(store, () => {});
}

/** A write to `key` of `store` is about to be submitted, or has settled. */
export function noteStorageWrite(store: StoreIdentity, key: string): void {
  eachOpen(store, (memo) => memo.changed(store, key));
}

/** Wrap one write so open memos see it begin and settle, however it ends. */
export function observedWrite<A, E, R>(
  store: StoreIdentity,
  key: string,
  write: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> {
  return Effect.suspend(() => {
    noteStorageWrite(store, key);
    return write;
  }).pipe(Effect.ensuring(Effect.sync(() => noteStorageWrite(store, key))));
}

/**
 * Declare that every write through `storage` reaches `noteStorageWrite` for
 * `root`, as long as its methods stay the ones it has now; or that `storage`
 * stores `key` at `prefix + key` in another store, observed only while that
 * one is.
 */
export function observeStorageWrites(storage: KVStorage, layer: Layer): KVStorage {
  if ("root" in layer) roots.set(layer.root, storage);
  observed.set(storage, {
    own: {
      get: storage.get,
      set: storage.set,
      delete: storage.delete,
      list: storage.list,
      compareAndSet: storage.compareAndSet,
    },
    layer,
  });
  return storage;
}

/** The underlying store and key a read of `key` reaches, when every layer is observed. */
export function physicalStorageAddress(
  storage: KVStorage,
  key: string,
): { store: StoreIdentity; key: string } | undefined {
  const entry = observed.get(storage);
  if (!entry) return undefined;
  const { own, layer } = entry;
  if (
    own.get !== storage.get ||
    own.set !== storage.set ||
    own.delete !== storage.delete ||
    own.list !== storage.list ||
    own.compareAndSet !== storage.compareAndSet
  )
    return undefined;
  return "root" in layer ? { store: layer.root, key } : physicalStorageAddress(layer.storage, layer.prefix + key);
}

interface StoreEntries {
  values: Map<string, string | null>;
  versions: Map<string, number>;
  started: Map<string, number>;
  writes: number;
}

const weakReferences = () => typeof WeakRef === "function" && typeof FinalizationRegistry === "function";

export class RequestReads {
  constructor(private readonly trace?: TimingTrace) {}
  private note(fresh: boolean, hit: boolean, value: string | null, started: number): void {
    this.trace?.record(
      fresh ? "memo.fresh" : hit ? "memo.hit" : "memo.miss",
      performance.now() - started,
      value === null ? 0 : utf8Length(value),
      0,
      value === null ? 1 : 0,
    );
  }
  private closed = false;
  private readonly stores = new Map<StoreIdentity, StoreEntries>();
  private readonly batches = new Map<KVStorage, { keys: string[]; values: Promise<(string | null)[]> }>();
  private readonly ref: WeakRef<RequestReads> | undefined = weakReferences() ? new WeakRef(this) : undefined;

  private entriesFor(store: StoreIdentity): StoreEntries {
    let entries = this.stores.get(store);
    if (!entries) {
      entries = { values: new Map(), versions: new Map(), started: new Map(), writes: 0 };
      this.stores.set(store, entries);
      pruneCollected(store);
      let memos = open.get(store);
      if (!memos) open.set(store, (memos = new Set()));
      memos.add(this.ref!);
    }
    return entries;
  }

  /** A write notice: forget `key` and refuse any read of it in flight. */
  changed(store: StoreIdentity, key: string): void {
    const entries = this.stores.get(store);
    if (!entries) return;
    entries.values.delete(key);
    entries.versions.set(key, ++entries.writes);
  }

  forget(storage: KVStorage, prefix: string): void {
    const address = this.closed || !this.ref ? undefined : physicalStorageAddress(storage, prefix);
    const entries = address && this.stores.get(address.store);
    if (!entries) return;
    for (const key of entries.started.keys()) if (key.startsWith(address.key)) this.changed(address.store, key);
  }

  /** A memoized answer, or how to record the value a storage read returns. */
  private lookup(
    storage: KVStorage,
    key: string,
    fresh: boolean,
    writesBefore?: number,
  ): { hit: true; value: string | null } | { hit: false; record: (value: string | null) => void } | undefined {
    const address = this.closed || !this.ref ? undefined : physicalStorageAddress(storage, key);
    if (!address) return undefined;
    const entries = this.entriesFor(address.store);
    if (!fresh && entries.values.has(address.key)) return { hit: true, value: entries.values.get(address.key)! };
    const writesSeen = writesBefore ?? entries.writes;
    const read = (entries.started.get(address.key) ?? 0) + 1;
    entries.started.set(address.key, read);
    return {
      hit: false,
      record: (value) => {
        if (entries.started.get(address.key) === read && (entries.versions.get(address.key) ?? 0) <= writesSeen)
          entries.values.set(address.key, value);
      },
    };
  }

  /**
   * `load` reads `key` from `storage`. Without `fresh`, a value this request
   * already read, with no observed write to that key since, answers instead.
   */
  read<E, R>(
    storage: KVStorage,
    key: string,
    load: Effect.Effect<string | null, E, R>,
    fresh = false,
  ): Effect.Effect<string | null, E, R> {
    return Effect.suspend(() => {
      const found = this.lookup(storage, key, fresh);
      if (!found && !this.trace) return load;
      const started = this.trace ? performance.now() : 0;
      if (found?.hit) {
        if (this.trace) this.note(fresh, true, found.value, started);
        return Effect.succeed(found.value);
      }
      return Effect.tap(load, (value) =>
        Effect.sync(() => {
          found?.record(value);
          if (this.trace) this.note(fresh, false, value, started);
        }),
      );
    });
  }

  /** Prefetch only keys whose callers already permit request-local staleness. */
  prefetch<E, R>(
    requests: readonly { storage: KVStorage; key: string }[],
    load: (storage: KVStorage, keys: readonly string[]) => Effect.Effect<(string | null)[], E, R>,
    linked?: { storage: KVStorage; generationKey: string; prefix: string; suffixes: readonly string[] },
  ): Effect.Effect<void, unknown, R> {
    return Effect.suspend(() => {
      const pending = requests.map(({ storage, key }) => ({
        address: physicalStorageAddress(storage, key),
        found: this.lookup(storage, key, false),
      }));
      if (this.trace)
        for (const { found } of pending) if (found?.hit) this.note(false, true, found.value, performance.now());
      const started = this.trace ? performance.now() : 0;
      const root = pending[0]?.address?.store;
      const storage = root && roots.get(root);
      if (!storage || pending.some(({ address, found }) => !found || address?.store !== root)) return Effect.void;
      if (pending.every(({ found }) => found?.hit)) return Effect.void;
      const generation = linked && physicalStorageAddress(linked.storage, linked.generationKey);
      const prefix = linked && physicalStorageAddress(linked.storage, linked.prefix);
      const snapshot = getNativeStorage(storage)?.catalogSnapshot;
      if (linked && snapshot && generation?.store === root && prefix?.store === root) {
        const writesBefore = this.entriesFor(root).writes;
        return Effect.map(
          snapshot(
            pending.map(({ address }) => address!.key),
            generation.key,
            prefix.key,
            linked.suffixes,
          ),
          (values) => {
            pending.forEach(({ address, found }) => {
              if (found && !found.hit) found.record(values.get(address!.key) ?? null);
            });
            for (const [key, value] of values) {
              if (pending.some(({ address }) => address!.key === key)) continue;
              const found = this.lookup(storage, key, false, writesBefore);
              if (found && !found.hit) found.record(value);
            }
          },
        );
      }
      const misses = pending.filter(({ found }) => found && !found.hit);
      if (!misses.length) return Effect.void;
      return Effect.map(
        load(
          storage,
          misses.map(({ address }) => address!.key),
        ),
        (values) => {
          misses.forEach(({ found }, i) => {
            if (found && !found.hit) {
              const value = values[i] ?? null;
              found.record(value);
              if (this.trace) this.note(false, false, value, started);
            }
          });
        },
      );
    });
  }

  readFresh<E, R>(
    requests: readonly { storage: KVStorage; key: string }[],
    load: (storage: KVStorage, keys: readonly string[]) => Effect.Effect<(string | null)[], E, R>,
  ): Effect.Effect<(string | null)[] | undefined, E, R> {
    return Effect.suspend(() => {
      const addresses = requests.map(({ storage, key }) => physicalStorageAddress(storage, key));
      const root = addresses[0]?.store;
      const storage = root && roots.get(root);
      if (!storage || addresses.some((address) => address?.store !== root)) return Effect.succeed(undefined);
      const found = requests.map(({ storage, key }) => this.lookup(storage, key, true));
      const started = this.trace ? performance.now() : 0;
      return Effect.map(
        load(
          storage,
          addresses.map((address) => address!.key),
        ),
        (values) =>
          found.map((entry, i) => {
            const value = values[i] ?? null;
            if (entry && !entry.hit) entry.record(value);
            if (this.trace) this.note(true, false, value, started);
            return value;
          }),
      );
    });
  }

  /** A value this request already read, with no observed write to `key` since; never reads storage. */
  peek(storage: KVStorage, key: string): string | null | undefined {
    const values = this.valuesFor(storage, key);
    return values?.map.has(values.key) ? values.map.get(values.key)! : undefined;
  }

  /**
   * `peek`, removed so the memo stops holding it. Never reads storage: a
   * caller that needs the value reads it itself.
   */
  take(storage: KVStorage, key: string): string | null | undefined {
    const value = this.peek(storage, key);
    if (value === undefined) return undefined;
    this.discard(storage, key);
    if (this.trace) this.note(false, true, value, performance.now());
    return value;
  }

  /** Stop holding a value nobody will read; not a read, so the trace records nothing. */
  discard(storage: KVStorage, key: string): void {
    const values = this.valuesFor(storage, key);
    values?.map.delete(values.key);
  }

  private valuesFor(storage: KVStorage, key: string): { map: Map<string, string | null>; key: string } | undefined {
    const address = this.closed || !this.ref ? undefined : physicalStorageAddress(storage, key);
    const map = address && this.stores.get(address.store)?.values;
    return map ? { map, key: address!.key } : undefined;
  }

  /** One read from storage, never from the memo. Those a request starts at the same moment go to a
   * store that can take them as one statement. */
  readTogether(storage: KVStorage, key: string): Promise<string | null> {
    const address = this.closed ? undefined : physicalStorageAddress(storage, key);
    const root = address && roots.get(address.store);
    const getMany = root && getNativeStorage(root)?.getMany;
    if (!getMany) return storage.get(key);
    let batch = this.batches.get(root);
    if (!batch) {
      const keys: string[] = [];
      const values = Promise.resolve().then(() => {
        this.batches.delete(root);
        return keys.length === 1 ? root.get(keys[0]!).then((value) => [value]) : runEdge(getMany(keys));
      });
      this.batches.set(root, (batch = { keys, values }));
    }
    const asked = batch.keys.indexOf(address.key);
    const position = asked === -1 ? batch.keys.push(address.key) - 1 : asked;
    return batch.values.then((values) => values[position] ?? null);
  }

  /** `read` for a Promise-shaped caller, without another Effect edge. */
  async readPromise(
    storage: KVStorage,
    key: string,
    load: () => Promise<string | null>,
    fresh = false,
  ): Promise<string | null> {
    const found = this.lookup(storage, key, fresh);
    const started = this.trace ? performance.now() : 0;
    if (found?.hit) {
      if (this.trace) this.note(fresh, true, found.value, started);
      return found.value;
    }
    const value = await load();
    found?.record(value);
    if (this.trace) this.note(fresh, false, value, started);
    return value;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const store of this.stores.keys()) if (this.ref) open.get(store)?.delete(this.ref);
    this.stores.clear();
  }
}
