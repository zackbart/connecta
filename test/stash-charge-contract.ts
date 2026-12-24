import { expect, it, vi } from "vitest";
import { Clock, Duration, Effect, Random } from "effect";
import * as storageRuntime from "../src/runtime/storage.js";
import { Registry } from "../src/registry.js";
import { resultKeys, scopes, stashLedgerKeys, stashExpiryKeys } from "../src/storage/keys.js";
import type { KVStorage } from "../src/types.js";
import { deferred } from "./fixtures/misc.js";
import { silentLogger } from "./helpers.js";

type Entry = [string, number, number];
const entries = (raw: string | null): Entry[] => (raw === null ? [] : JSON.parse(raw).entries);
const make = (storage: KVStorage, capacity = 1, maxBytes = capacity) =>
  new Registry([], { storage, logger: silentLogger, results: { maxStashEntries: capacity, maxStashBytes: maxBytes } });
const chunk = (id: string, index = 0) => scopes.results + resultKeys.chunk(id, index);
const WRITE_MS = 30_000;
const COMPLETION_MS = 15_000;
const TTL_MS = 900_000;

type StashFixtureFactory = () => Promise<{
  storage: KVStorage;
  advance?: (ms: number) => Promise<void>;
  expiries?: () => Promise<(number | null)[]>;
}>;

async function clocked(
  open: StashFixtureFactory,
  { random = 0.999999, maxPauseMs = 250, timers }: { random?: number; maxPauseMs?: number; timers?: number[] } = {},
) {
  const fixture = await open();
  let clock = Date.now();
  const start = clock;
  let callerSkew = 0;
  const spy = vi.spyOn(Date, "now").mockImplementation(() => clock);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const liveClock = Clock.Clock.defaultValue();
  let retryMs = 0;
  const pauses: number[] = [];
  const testClock: Clock.Clock = {
    ...liveClock,
    currentTimeMillisUnsafe: () => clock + callerSkew,
    currentTimeMillis: Effect.sync(() => clock + callerSkew),
    currentTimeNanosUnsafe: () => BigInt(clock + callerSkew) * 1_000_000n,
    currentTimeNanos: Effect.sync(() => BigInt(clock + callerSkew) * 1_000_000n),
    monotonicTimeNanosUnsafe: () => liveClock.monotonicTimeNanosUnsafe(),
    sleep: (duration) => {
      const ms = Duration.toMillis(duration);
      if (ms > maxPauseMs) {
        if (timers && !timers.includes(ms)) return Effect.die(new Error(`unexpected ${ms} ms sleep`));
        return liveClock.sleep(duration);
      }
      pauses.push(ms);
      return Effect.promise(() => {
        retryMs += ms;
        return vi.advanceTimersByTimeAsync(ms);
      });
    },
  };
  const runOnPartition = storageRuntime.runOnPartition;
  const runner = vi
    .spyOn(storageRuntime, "runOnPartition")
    .mockImplementation((effect, partition) =>
      runOnPartition(
        effect.pipe(
          Effect.provideService(Clock.Clock, testClock),
          Effect.provideService(Random.Random, { nextDoubleUnsafe: () => random, nextIntUnsafe: () => 0 }),
        ),
        partition,
      ),
    );
  return {
    ...fixture,
    start,
    now: () => clock,
    skewCaller: (ms: number) => {
      callerSkew = ms;
    },
    retryMs: () => retryMs,
    pauses: () => [...pauses],
    restore: () => {
      runner.mockRestore();
      vi.useRealTimers();
      spy.mockRestore();
    },
    tick: async (ms: number) => {
      clock += ms;
      await fixture.advance?.(ms);
    },
    boundedRows: async (deadline: number) => {
      for (const expiry of (await fixture.expiries?.()) ?? []) {
        expect(expiry).not.toBeNull();
        expect(expiry).toBeLessThanOrEqual(deadline);
      }
    },
  };
}

export function stashClockSkewContract(open: StashFixtureFactory): void {
  it("INV-7: refuses a second stash while its charge is live in storage despite an ahead caller clock", async () => {
    const f = await clocked(open);
    try {
      expect(await make(f.storage).stashResult("first", ["x"], 900)).toBe(true);
      const charged = entries(await f.storage.get(stashLedgerKeys.ledger));
      expect(charged).toHaveLength(1);
      await f.tick(TTL_MS - 60_000);
      f.skewCaller(120_000);
      expect(await f.storage.get(chunk("first"))).toBe("x");
      expect(await make(f.storage).stashResult("second", ["x"], 900)).toBe(false);
      expect(await f.storage.get(chunk("first"))).toBe("x");
      expect(await f.storage.get(chunk("second"))).toBeNull();
      expect(entries(await f.storage.get(stashLedgerKeys.ledger))).toEqual(charged);
      expect(await f.storage.get(stashExpiryKeys.deadline(charged[0]![2]))).toBe("live");
      await f.tick(120_000);
      expect(await f.storage.get(chunk("first"))).toBeNull();
      expect(await f.storage.get(stashExpiryKeys.deadline(charged[0]![2]))).toBeNull();
      f.skewCaller(0);
      expect(await make(f.storage).stashResult("recovered", ["x"], 900)).toBe(true);
    } finally {
      f.restore();
    }
  });

  it("INV-7: keeps a live charge's expiry proof apart from a concurrent probe of an older deadline", async () => {
    const f = await clocked(open);
    try {
      expect(await make(f.storage).stashResult("first", ["x"], 900)).toBe(true);
      await f.tick(TTL_MS - 60_000);
      f.skewCaller(120_000);
      const olderDeadline = f.now() - 1;
      const interleaved: KVStorage = Object.assign(Object.create(f.storage) as KVStorage, {
        get: async (key: string) => {
          if (key.startsWith("result-stash-expiry:")) {
            await f.storage.set(stashExpiryKeys.deadline(olderDeadline), "live", { expiresAtMs: olderDeadline });
          }
          return f.storage.get(key);
        },
      });
      expect(await make(interleaved).stashResult("second", ["x"], 900)).toBe(false);
      expect(await f.storage.get(chunk("second"))).toBeNull();
    } finally {
      f.restore();
    }
  });
}

export function stashChargeContract(open: StashFixtureFactory): void {
  stashClockSkewContract(open);

  it("INV-7: bounds reservation reads and starts no storage work after a stalled read resumes", async () => {
    const f = await clocked(open);
    let entered!: () => void;
    let release!: () => void;
    const reading = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const compareAndSet = vi.fn(f.storage.compareAndSet.bind(f.storage));
    const storage: KVStorage = {
      ...f.storage,
      async get(key) {
        if (key === stashLedgerKeys.ledger) {
          entered();
          await gate;
        }
        return f.storage.get(key);
      },
      compareAndSet,
    };
    let outcome: boolean | undefined;
    const pending = make(storage)
      .stashResult("stalled-reservation", ["x"], 900)
      .then((value) => {
        outcome = value;
      });
    try {
      await reading;
      await vi.advanceTimersByTimeAsync(WRITE_MS + COMPLETION_MS - 1);
      expect(outcome).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(outcome).toBe(false);
      release();
      await pending;
      expect(compareAndSet).not.toHaveBeenCalled();
      expect(await f.storage.get(chunk("stalled-reservation"))).toBeNull();
    } finally {
      release();
      await pending;
      f.restore();
    }
  });

  it("INV-7: prunes an expired charge from a still-live ledger with aligned clocks", async () => {
    const f = await clocked(open);
    try {
      expect(await make(f.storage, 2).stashResult("short", ["x"], 60)).toBe(true);
      const short = entries(await f.storage.get(stashLedgerKeys.ledger))[0]!;
      expect(await make(f.storage, 2).stashResult("long", ["x"], 900)).toBe(true);
      const long = entries(await f.storage.get(stashLedgerKeys.ledger))[1]!;
      await f.tick(120_000);
      expect(await f.storage.get(chunk("short"))).toBeNull();
      expect(await f.storage.get(chunk("long"))).toBe("x");
      expect(await make(f.storage, 2).stashResult("replacement", ["x"], 900)).toBe(true);
      const charged = entries(await f.storage.get(stashLedgerKeys.ledger));
      expect(charged).toHaveLength(2);
      expect(charged).toContainEqual(long);
      expect(charged).not.toContainEqual(short);
      expect(await f.storage.get(stashExpiryKeys.deadline(short[2]))).toBeNull();
      expect(await make(f.storage, 2).stashResult("full", ["x"], 900)).toBe(false);
    } finally {
      f.restore();
    }
  });

  it.each([1])("INV-7: retains a rejected write's charge through its late chunk %s commit", async (index) => {
    const f = await clocked(open);
    const inner = f.storage;
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    let late: Promise<void> | undefined;
    let deletions = 0;
    const storage: KVStorage = {
      ...inner,
      async set(key, value, options) {
        if (key === chunk("rejected", index)) {
          late = gate.then(() => inner.set(key, value, options));
          throw new Error("response rejected before backend commit");
        }
        await inner.set(key, value, options);
      },
      async delete(key) {
        deletions++;
        await inner.delete(key);
      },
    };
    try {
      await expect(make(storage, 1, 2).stashResult("rejected", ["h", "x"], 900)).rejects.toThrow("response rejected");
      expect(deletions).toBe(2);
      expect(await inner.list(scopes.results)).toEqual([]);
      expect(entries(await inner.get(stashLedgerKeys.ledger))).toEqual([
        [expect.any(String), 2, f.start + WRITE_MS + TTL_MS],
      ]);
      expect(await make(inner, 1, 2).stashResult("replacement", ["x"], 900)).toBe(false);
      finish();
      await late;
      expect(await inner.get(chunk("rejected", index))).toBe(index === 0 ? "h" : "x");
      expect(await inner.list(scopes.results)).toHaveLength(1);
      await f.tick(TTL_MS - 1_000);
      expect(await inner.get(chunk("rejected", index))).not.toBeNull();
      expect(await make(inner, 1, 2).stashResult("still-full", ["x"], 900)).toBe(false);
      await f.tick(WRITE_MS + 1_001);
      expect(await inner.list("")).toEqual([]);
      expect(await make(inner, 1, 2).stashResult("recovered", ["x"], 900)).toBe(true);
    } finally {
      finish();
      await late;
      f.restore();
    }
  });

  it.each(["timeout", "rejection"])(
    "INV-7: returns within the cleanup budget with stalled deletion after %s",
    async (failure) => {
      const f = await clocked(open);
      const inner = f.storage;
      let entered!: () => void, finishWrite!: () => void, deleting!: () => void, finishDelete!: () => void;
      const writing = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const writeGate = new Promise<void>((resolve) => {
        finishWrite = resolve;
      });
      const cleanup = new Promise<void>((resolve) => {
        deleting = resolve;
      });
      const deleteGate = new Promise<void>((resolve) => {
        finishDelete = resolve;
      });
      let lateWrite: Promise<void> | undefined, lateDelete: Promise<void> | undefined;
      let deletions = 0,
        ledgerWrites = 0;
      const storage: KVStorage = {
        ...inner,
        async set(key, value, options) {
          entered();
          if (failure === "rejection") throw new Error("unconfirmed write failure");
          lateWrite = writeGate.then(() => inner.set(key, value, options));
          await lateWrite;
        },
        async delete(key) {
          deletions++;
          deleting();
          lateDelete = deleteGate.then(() => inner.delete(key));
          await lateDelete;
        },
        async compareAndSet(...args) {
          ledgerWrites++;
          return inner.compareAndSet(...args);
        },
      };
      let outcome: boolean | "rejected" | undefined;
      const first = make(storage, 1, 2)
        .stashResult("stalled", ["h", "x"], 900)
        .then(
          (value) => {
            outcome = value;
          },
          () => {
            outcome = "rejected";
          },
        );
      try {
        await writing;
        if (failure === "timeout") {
          await f.tick(WRITE_MS);
          await vi.advanceTimersByTimeAsync(WRITE_MS);
        }
        await cleanup;
        await vi.advanceTimersByTimeAsync(COMPLETION_MS - 1);
        expect(outcome).toBeUndefined();
        await vi.advanceTimersByTimeAsync(1);
        expect(outcome).toBe(failure === "timeout" ? false : "rejected");
        await first;
        expect(entries(await inner.get(stashLedgerKeys.ledger))[0]![2]).toBe(f.start + WRITE_MS + TTL_MS);
        expect(await make(inner, 1, 2).stashResult("still-full", ["x"], 900)).toBe(false);
        finishDelete();
        await lateDelete;
        finishWrite();
        await lateWrite;
        expect(deletions).toBe(1);
        expect(ledgerWrites).toBe(1);
        expect(await inner.get(chunk("stalled"))).toBeNull();
        await f.tick(WRITE_MS + TTL_MS + 1);
        expect(await inner.list("")).toEqual([]);
        expect(await make(inner, 1, 2).stashResult("recovered", ["x"], 900)).toBe(true);
      } finally {
        finishDelete();
        finishWrite();
        await Promise.all([first, lateWrite, lateDelete]);
        f.restore();
      }
    },
    30_000,
  );

  it("INV-7: ends a cleanup that starts 31 seconds in at the 45-second outer budget, before its own 15 seconds", async () => {
    const f = await clocked(open);
    const inner = f.storage;
    const reservationMs = 31_000;
    let reading!: () => void, finishRead!: () => void, deleting!: () => void, finishDelete!: () => void;
    const read = new Promise<void>((resolve) => {
      reading = resolve;
    });
    const readGate = new Promise<void>((resolve) => {
      finishRead = resolve;
    });
    const cleanup = new Promise<void>((resolve) => {
      deleting = resolve;
    });
    const deleteGate = new Promise<void>((resolve) => {
      finishDelete = resolve;
    });
    let stalledRead = false;
    let lateDelete: Promise<void> | undefined;
    const storage: KVStorage = {
      ...inner,
      async get(key) {
        if (key === stashLedgerKeys.ledger && !stalledRead) {
          stalledRead = true;
          reading();
          await readGate;
        }
        return inner.get(key);
      },
      async set() {
        throw new Error("unconfirmed write failure");
      },
      async delete(key) {
        deleting();
        lateDelete = deleteGate.then(() => inner.delete(key));
        await lateDelete;
      },
    };
    let outcome: boolean | "rejected" | undefined;
    const pending = make(storage, 1, 2)
      .stashResult("late", ["h", "x"], 900)
      .then(
        (value) => {
          outcome = value;
        },
        () => {
          outcome = "rejected";
        },
      );
    try {
      await read;
      await f.tick(reservationMs);
      await vi.advanceTimersByTimeAsync(reservationMs);
      finishRead();
      await cleanup;
      await vi.advanceTimersByTimeAsync(WRITE_MS + COMPLETION_MS - reservationMs - 1);
      expect(outcome).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(outcome).toBe(false);
      expect(entries(await inner.get(stashLedgerKeys.ledger))).toEqual([
        [expect.any(String), 2, f.start + reservationMs + WRITE_MS + TTL_MS],
      ]);
      expect(await make(inner, 1, 2).stashResult("still-full", ["x"], 900)).toBe(false);
    } finally {
      finishRead();
      finishDelete();
      await Promise.all([pending, lateDelete]);
      f.restore();
    }
  });

  it.each([
    { name: "no one else books", contended: false, ledgerReads: 1 },
    { name: "another isolate books in between", contended: true, ledgerReads: 2 },
  ])("INV-7: settles a stash from the ledger it booked when $name", async ({ contended, ledgerReads }) => {
    const f = await clocked(open);
    const inner = f.storage;
    let reads = 0;
    const storage: KVStorage = {
      ...inner,
      async get(key) {
        if (key === stashLedgerKeys.ledger) reads++;
        return inner.get(key);
      },
      async set(...args) {
        await inner.set(...args);
        if (contended) expect(await make(inner, 2).stashResult("competitor", ["x"], 900)).toBe(true);
      },
    };
    try {
      expect(await make(storage, 2).stashResult("settled", ["x"], 900)).toBe(true);
      expect(entries(await inner.get(stashLedgerKeys.ledger))).toEqual(
        Array.from({ length: contended ? 2 : 1 }, () => [expect.any(String), 1, f.start + TTL_MS]),
      );
      expect(reads).toBe(ledgerReads);
      expect(f.pauses()).toEqual([]);
    } finally {
      f.restore();
    }
  });

  it.each(["get", "compareAndSet"] as const)(
    "INV-7: returns within the settlement budget with stalled %s",
    async (operation) => {
      const f = await clocked(open);
      const inner = f.storage;
      let entered!: () => void, finish!: () => void;
      const settling = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const gate = new Promise<void>((resolve) => {
        finish = resolve;
      });
      let written = false,
        ledgerReads = 0,
        ledgerWrites = 0;
      let late: Promise<unknown> | undefined;
      const storage: KVStorage = {
        ...inner,
        async set(...args) {
          await inner.set(...args);
          written = true;
        },
        async get(key) {
          ledgerReads++;
          if (written && operation === "get") {
            entered();
            late = gate.then(() => inner.get(key));
            return (await late) as string | null;
          }
          return inner.get(key);
        },
        async compareAndSet(...args) {
          ledgerWrites++;
          if (written && operation === "compareAndSet") {
            entered();
            late = gate.then(() => inner.compareAndSet(...args));
            return (await late) as boolean;
          }
          if (written) return false;
          return inner.compareAndSet(...args);
        },
      };
      let outcome: boolean | undefined;
      const first = make(storage)
        .stashResult("settling", ["x"], 900)
        .then((value) => {
          outcome = value;
        });
      try {
        await settling;
        await vi.advanceTimersByTimeAsync(COMPLETION_MS - 1);
        expect(outcome).toBeUndefined();
        await vi.advanceTimersByTimeAsync(1);
        expect(outcome).toBe(true);
        await first;
        expect(await inner.get(chunk("settling"))).toBe("x");
        expect(entries(await inner.get(stashLedgerKeys.ledger))[0]![2]).toBe(f.start + WRITE_MS + TTL_MS);
        expect(await make(inner).stashResult("still-full", ["x"], 900)).toBe(false);
        const counts = [ledgerReads, ledgerWrites];
        finish();
        await late;
        expect([ledgerReads, ledgerWrites]).toEqual(counts);
        await f.tick(WRITE_MS + TTL_MS + 1);
        expect(await inner.list("")).toEqual([]);
        expect(await make(inner).stashResult("recovered", ["x"], 900)).toBe(true);
      } finally {
        finish();
        await Promise.all([first, late]);
        f.restore();
      }
    },
    30_000,
  );

  it.each([
    { name: "contention-exhausted settlement", slow: false, releaseLosses: 0, settlementLosses: 32, transient: false },
    {
      name: "exhausted release and fallback settlement",
      slow: true,
      releaseLosses: 32,
      settlementLosses: 32,
      transient: false,
    },
  ])(
    "INV-7: recovers stash capacity after $name",
    async ({ slow, releaseLosses, settlementLosses, transient }) => {
      const f = await clocked(open);
      const inner = f.storage;
      let reservation: string | undefined;
      let booked = 0;
      const capacity = releaseLosses + settlementLosses >= 64 ? 128 : transient ? 1 : 64;
      const competitor = make(inner, capacity);
      let competing = 0,
        lostRelease = 0,
        lostSettlement = 0,
        errors = 0;
      const storage: KVStorage = {
        ...inner,
        async set(key, value, options) {
          if (slow && key === chunk("victim")) await f.tick(31_000);
          await inner.set(key, value, options);
        },
        async compareAndSet(key, expected, next, options) {
          if (key === stashLedgerKeys.ledger) {
            const own = entries(next).find((entry) => !entries(expected).some((old) => old[0] === entry[0]));
            if (reservation === undefined && own) {
              reservation = own[0];
              booked = own[2];
            }
            if (entries(expected).some((entry) => entry[0] === reservation)) {
              const victim = entries(next).find((entry) => entry[0] === reservation);
              if (transient && victim && victim[2] < booked && errors++ === 0)
                throw new Error("transient settlement failure");
              if (
                (!victim && lostRelease < releaseLosses) ||
                (victim && victim[2] < booked && lostSettlement < settlementLosses)
              ) {
                expect(await competitor.stashResult(`competitor-${competing++}`, ["x"], 900)).toBe(true);
                if (victim) lostSettlement++;
                else lostRelease++;
              }
            }
          }
          return inner.compareAndSet(key, expected, next, options);
        },
      };
      try {
        expect(await make(storage, capacity).stashResult("victim", ["x"], 900)).toBe(!slow);
        expect(lostRelease).toBe(releaseLosses);
        expect(lostSettlement).toBe(settlementLosses);
        expect(f.retryMs()).toBeLessThan(COMPLETION_MS);
        if (transient) expect(errors).toBeGreaterThan(1);
        expect(await inner.get(chunk("victim"))).toBe(slow ? null : "x");
        const victim = entries(await inner.get(stashLedgerKeys.ledger)).find((entry) => entry[0] === reservation)!;
        expect(booked).toBe(f.start + WRITE_MS + TTL_MS);
        expect(victim[2]).toBe(settlementLosses ? booked : f.start + TTL_MS);
        for (let index = competing + 1; index < capacity; index++) {
          expect(await make(inner, capacity).stashResult(`before-expiry-${index}`, ["x"], 900)).toBe(true);
        }
        expect(await make(inner, capacity).stashResult("still-full", ["x"], 900)).toBe(false);
        const latest = entries(await inner.get(stashLedgerKeys.ledger)).reduce(
          (end, entry) => Math.max(end, entry[2]),
          booked,
        );
        await f.boundedRows(latest);
        await f.tick(booked - f.now() + 1);
        expect(await inner.get(chunk("victim"))).toBeNull();
        expect(
          entries(await inner.get(stashLedgerKeys.ledger)).filter(
            (entry) => entry[0] === reservation && entry[2] > f.now(),
          ),
        ).toEqual([]);
        await f.tick(Math.max(0, latest - f.now() + 1));
        expect(await inner.list("")).toEqual([]);
        for (let index = 0; index < capacity; index++) {
          expect(await make(inner, capacity).stashResult(`recovered-${index}`, ["x"], 900)).toBe(true);
        }
        expect(await make(inner, capacity).stashResult("full", ["x"], 900)).toBe(false);
        expect(entries(await inner.get(stashLedgerKeys.ledger))).toHaveLength(capacity);
      } finally {
        f.restore();
      }
    },
    60_000,
  );

  it.each([
    { capacity: 1, final: false, confirmFails: false },
    { capacity: 1, final: true, confirmFails: false },
    { capacity: 1, final: true, confirmFails: true },
  ])(
    "INV-7: books an ambiguous CAS once (capacity=$capacity, final=$final, confirmFails=$confirmFails)",
    async ({ capacity, final, confirmFails }) => {
      const f = await clocked(open);
      const inner = f.storage;
      let attempts = 0,
        commits = 0;
      let booked = 0;
      let ambiguous = false;
      const storage: KVStorage = {
        ...inner,
        async get(key) {
          if (confirmFails && ambiguous && key === stashLedgerKeys.ledger) throw new Error("confirmation unavailable");
          return inner.get(key);
        },
        async compareAndSet(key, expected, next, options) {
          if (key === stashLedgerKeys.ledger && !ambiguous) {
            if (final && ++attempts < 32) return false;
            expect(await inner.compareAndSet(key, expected, next, options)).toBe(true);
            commits++;
            booked = entries(next)[0]![2];
            ambiguous = true;
            await f.tick(5_000);
            throw new Error("committed but response failed");
          }
          return inner.compareAndSet(key, expected, next, options);
        },
      };
      try {
        expect(await make(storage, capacity).stashResult("first", ["x"], 900)).toBe(!confirmFails);
        expect(commits).toBe(1);
        expect(booked).toBe(f.start + WRITE_MS + TTL_MS);
        const live = entries(await inner.get(stashLedgerKeys.ledger));
        expect(live).toHaveLength(1);
        expect(live[0]![2]).toBe(confirmFails ? booked : booked - WRITE_MS);
        expect(await inner.get(chunk("first"))).toBe(confirmFails ? null : "x");
        expect(await inner.list(stashLedgerKeys.family.prefixes[0])).toEqual([stashLedgerKeys.ledger]);
        if (capacity === 2) expect(await make(inner, capacity).stashResult("second", ["x"], 900)).toBe(true);
        expect(await make(inner, capacity).stashResult("full", ["x"], 900)).toBe(false);
        await f.boundedRows(booked);
        await f.tick(booked - f.now() + 1);
        expect(await inner.list("")).toEqual([]);
        expect(await make(inner, capacity).stashResult("recovered", ["x"], 900)).toBe(true);
      } finally {
        f.restore();
      }
    },
    30_000,
  );

  it.each(["interrupted settlement"])(
    "INV-7: leaves no completion rows after %s",
    async (failure) => {
      const f = await clocked(open);
      const inner = f.storage;
      let deletionAttempts = 0;
      let interrupted = false;
      const storage: KVStorage = {
        ...inner,
        async set(key, value, options) {
          expect(key.startsWith(stashLedgerKeys.family.prefixes[0])).toBe(false);
          await inner.set(key, value, options);
        },
        async get(key) {
          if (interrupted && key === stashLedgerKeys.ledger)
            throw new Error("process unavailable after settlement commit");
          return inner.get(key);
        },
        async delete() {
          deletionAttempts++;
          throw new Error("cleanup failed");
        },
        async compareAndSet(key, expected, next, options) {
          const applied = await inner.compareAndSet(key, expected, next, options);
          if (failure === "interrupted settlement" && applied && entries(expected).length) {
            interrupted = true;
            throw new Error("interrupted after settlement commit");
          }
          return applied;
        },
      };
      try {
        expect(await make(storage).stashResult("first", ["x"], 900)).toBe(true);
        expect(deletionAttempts).toBe(0);
        expect(await inner.list(stashLedgerKeys.family.prefixes[0])).toEqual([stashLedgerKeys.ledger]);
        await f.boundedRows(f.start + TTL_MS);
        await f.tick(TTL_MS + WRITE_MS + 1);
        expect(await inner.list("")).toEqual([]);
        expect(await make(inner).stashResult("recovered", ["x"], 900)).toBe(true);
      } finally {
        f.restore();
      }
    },
    30_000,
  );

  it.each([
    { delay: 31_000, rejects: false, capacity: 1, maxBytes: 100 },
    { delay: 90_000, rejects: true, capacity: 100, maxBytes: 1 },
  ])(
    "INV-7: holds orphan capacity after a $delay ms write and failed cleanup ($capacity entries, $maxBytes bytes, rejects=$rejects)",
    async ({ delay, rejects, capacity, maxBytes }) => {
      const f = await clocked(open);
      const inner = f.storage;
      const storage: KVStorage = {
        ...inner,
        async set(key, value, options) {
          if (key === chunk("orphan")) await f.tick(delay);
          await inner.set(key, value, options);
          if (key === chunk("orphan") && rejects) throw new Error("write failed after persisting");
        },
        async delete() {
          throw new Error("cleanup unavailable");
        },
      };
      try {
        const first = make(storage, capacity, maxBytes).stashResult("orphan", ["x"], 900);
        if (rejects) await expect(first).rejects.toThrow();
        else expect(await first).toBe(false);
        expect(await inner.get(chunk("orphan"))).toBe("x");
        expect(await make(inner, capacity, maxBytes).stashResult("full", ["x"], 900)).toBe(false);
        await f.boundedRows(f.start + WRITE_MS + TTL_MS);
        await f.tick(f.start + TTL_MS - 1_000 - f.now());
        expect(await inner.get(chunk("orphan"))).toBe("x");
        expect(await make(inner, capacity, maxBytes).stashResult("still-full", ["x"], 900)).toBe(false);
        await f.tick(WRITE_MS + 1_001);
        expect(await inner.list("")).toEqual([]);
        expect(await make(inner, capacity, maxBytes).stashResult("recovered", ["x"], 900)).toBe(true);
      } finally {
        f.restore();
      }
    },
  );

  it.each([true])(
    "INV-7: aborts a pending write within 30 seconds and bounds its late commit (cleanupFails=%s)",
    async (cleanupFails) => {
      const f = await clocked(open);
      const inner = f.storage;
      let entered!: () => void, finish!: () => void;
      const writing = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const gate = new Promise<void>((resolve) => {
        finish = resolve;
      });
      let committed!: () => void;
      const late = new Promise<void>((resolve) => {
        committed = resolve;
      });
      const storage: KVStorage = {
        ...inner,
        async set(key, value, options) {
          if (key === chunk("pending", 1)) {
            entered();
            await gate;
          }
          await inner.set(key, value, options);
          if (key === chunk("pending", 1)) committed();
        },
        async delete(key) {
          if (cleanupFails) throw new Error("cleanup unavailable");
          await inner.delete(key);
        },
      };
      const first = make(storage, 1, 2).stashResult("pending", ["h", "x"], 900);
      try {
        await writing;
        await f.tick(WRITE_MS - 1);
        expect(await make(inner, 1, 2).stashResult("full", ["x"], 900)).toBe(false);
        await f.tick(1);
        await vi.advanceTimersByTimeAsync(WRITE_MS);
        expect(await first).toBe(false);
        expect(entries(await inner.get(stashLedgerKeys.ledger))[0]![2]).toBe(f.start + WRITE_MS + TTL_MS);
        expect(await inner.get(chunk("pending"))).toBeNull();
        expect(await make(inner, 1, 2).stashResult("still-full", ["x"], 900)).toBe(false);
        await f.tick(TTL_MS + 1);
        expect(await inner.list("")).toEqual([]);
        finish();
        await late;
        expect(await inner.list("")).toEqual([]);
        await f.boundedRows(f.start + WRITE_MS + TTL_MS);
        expect(await make(inner, 1, 2).stashResult("recovered", ["x"], 900)).toBe(true);
      } finally {
        finish();
        await first.catch(() => undefined);
        f.restore();
      }
    },
    30_000,
  );

  it("INV-7: admits exactly one of 16 concurrent bookings at capacity one", async () => {
    const { storage } = await open();
    const results = await Promise.all(
      Array.from({ length: 16 }, (_, index) => make(storage).stashResult(`claim-${index}`, ["x"], 900)),
    );
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(entries(await storage.get(stashLedgerKeys.ledger))).toHaveLength(1);
    expect(await storage.list(scopes.results)).toHaveLength(1);
  });
}

export function stashLedgerContract(open: StashFixtureFactory): void {
  const digest = async (id: string) =>
    Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(id))), (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join("");

  it.each([
    { random: 0.999999, pauses: [4, 8, 16, 32, 64, 128, ...Array<number>(25).fill(250)] },
    { random: 0.5, pauses: [3, 5, 9, 17, 33, 65, ...Array<number>(25).fill(126)] },
    { random: 0, pauses: Array<number>(31).fill(1) },
  ])(
    "INV-7: swaps the ledger at most 32 times, pausing a jittered window that doubles from 4 ms to 250 ms (random $random), then keeps the preview",
    async ({ random, pauses }) => {
      const f = await clocked(open, { random, maxPauseMs: 1_000, timers: [45_000] });
      let swaps = 0;
      const storage: KVStorage = {
        ...f.storage,
        async compareAndSet(key, expected, next, options) {
          if (key !== stashLedgerKeys.ledger) return f.storage.compareAndSet(key, expected, next, options);
          swaps++;
          return false;
        },
      };
      try {
        expect(await make(storage).stashResult("contended", ["x"], 900)).toBe(false);
        expect(swaps).toBe(32);
        expect(f.pauses()).toEqual(pauses);
        expect(await f.storage.get(stashLedgerKeys.ledger)).toBeNull();
        expect(await f.storage.get(chunk("contended"))).toBeNull();
      } finally {
        f.restore();
      }
    },
  );

  it("INV-7: releases a 32-chunk result 16 deletes at a time and frees its charge only after every chunk is gone", async () => {
    const f = await clocked(open);
    const gate = deferred<void>();
    const entered = deferred<void>();
    const order: string[] = [];
    let inFlight = 0;
    let peak = 0;
    const storage: KVStorage = {
      ...f.storage,
      async delete(key) {
        const index = order.push(key) - 1;
        inFlight++;
        peak = Math.max(peak, inFlight);
        entered.resolve();
        if (index < 16) await gate.promise;
        await f.storage.delete(key);
        inFlight--;
      },
      async compareAndSet(key, expected, next, options) {
        if (key === stashLedgerKeys.ledger) order.push("ledger");
        return f.storage.compareAndSet(key, expected, next, options);
      },
    };
    const chunks = Array.from({ length: 32 }, (_, index) => `${index % 10}`);
    try {
      expect(await make(f.storage, 1, 32).stashResult("paged", chunks, 900)).toBe(true);
      const released = make(storage, 1, 32).releaseResult("paged", 32);
      await entered.promise;
      expect(inFlight).toBe(16);
      gate.resolve();
      await released;
      expect(peak).toBe(16);
      expect(order.slice(0, 32).sort()).toEqual(chunks.map((_, index) => chunk("paged", index)).sort());
      expect(order.slice(32)).toEqual(["ledger"]);
      expect(await f.storage.list("")).toEqual([]);
      expect(await make(f.storage, 1, 32).stashResult("next", chunks, 900)).toBe(true);
    } finally {
      gate.resolve();
      f.restore();
    }
  });

  it("INV-7: keeps the charge of a release that could not delete every chunk until the chunks expire", async () => {
    const f = await clocked(open);
    const storage: KVStorage = {
      ...f.storage,
      async delete(key) {
        if (key === chunk("kept", 1)) throw new Error("delete unavailable");
        await f.storage.delete(key);
      },
    };
    try {
      expect(await make(f.storage, 1, 2).stashResult("kept", ["h", "x"], 900)).toBe(true);
      const charged = entries(await f.storage.get(stashLedgerKeys.ledger));
      expect(charged).toEqual([[await digest("kept"), 2, f.start + TTL_MS]]);
      await expect(make(storage, 1, 2).releaseResult("kept", 2)).resolves.toBeUndefined();
      expect(entries(await f.storage.get(stashLedgerKeys.ledger))).toEqual(charged);
      expect(await f.storage.get(chunk("kept", 1))).toBe("x");
      await f.tick(TTL_MS - 1);
      expect(await make(f.storage, 1, 2).stashResult("blocked", ["x"], 900)).toBe(false);
      expect(await f.storage.get(chunk("kept", 1))).toBe("x");
      await f.tick(1);
      expect(await f.storage.get(chunk("kept", 1))).toBeNull();
      expect(await make(f.storage, 1, 2).stashResult("recovered", ["x"], 900)).toBe(true);
    } finally {
      f.restore();
    }
  });

  it.each<[string, (later: number) => string]>([
    ["undecodable JSON", () => "{"],
    ["a ledger with no entries field", () => JSON.stringify({ v: 1 })],
    ["entries that are not a list", (later) => JSON.stringify({ v: 1, entries: { 0: ["a", 1, later] } })],
    ["a charge with a fourth field", (later) => JSON.stringify({ v: 1, entries: [["a", 1, later, 0]] })],
    ["a charge named by a number", (later) => JSON.stringify({ v: 1, entries: [[7, 1, later]] })],
    ["a charge of negative bytes", (later) => JSON.stringify({ v: 1, entries: [["a", -1, later]] })],
    ["a charge of fractional bytes", (later) => JSON.stringify({ v: 1, entries: [["a", 0.5, later]] })],
    ["a charge with a fractional expiry", (later) => JSON.stringify({ v: 1, entries: [["a", 1, later + 0.5]] })],
  ])("INV-7: reads %s as no charge and replaces it with the next booking", async (_case, ledger) => {
    const f = await clocked(open);
    try {
      await f.storage.set(stashLedgerKeys.ledger, ledger(f.start + TTL_MS));
      expect(await make(f.storage, 2, 1).stashResult("fresh", ["x"], 900)).toBe(true);
      expect(entries(await f.storage.get(stashLedgerKeys.ledger))).toEqual([
        [await digest("fresh"), 1, f.start + TTL_MS],
      ]);
    } finally {
      f.restore();
    }
  });

  it("INV-6: charges a result under the digest of its id, never the id, and releases it by that digest", async () => {
    const f = await clocked(open);
    const id = "result-7f3a9c-private-handle";
    try {
      expect(await make(f.storage).stashResult(id, ["x"], 900)).toBe(true);
      const ledger = await f.storage.get(stashLedgerKeys.ledger);
      expect(ledger).not.toContain(id);
      expect(entries(ledger)).toEqual([[await digest(id), 1, f.start + TTL_MS]]);
      await make(f.storage).releaseResult(id, 1);
      expect(await f.storage.get(stashLedgerKeys.ledger)).toBeNull();
      expect(await make(f.storage).stashResult("next", ["x"], 900)).toBe(true);
    } finally {
      f.restore();
    }
  });

  it("INV-7: charges a stash the total length of its chunks, not their count", async () => {
    const f = await clocked(open);
    try {
      expect(await make(f.storage, 2, 4).stashResult("five", ["ab", "cde"], 900)).toBe(false);
      expect(await f.storage.get(stashLedgerKeys.ledger)).toBeNull();
      expect(await f.storage.get(chunk("five", 1))).toBeNull();
      expect(await make(f.storage, 2, 5).stashResult("five", ["ab", "cde"], 900)).toBe(true);
      expect(entries(await f.storage.get(stashLedgerKeys.ledger))).toEqual([
        [await digest("five"), 5, f.start + TTL_MS],
      ]);
    } finally {
      f.restore();
    }
  });

  it.each([
    { bookingMs: 29_999, stashed: true, writes: 2 },
    { bookingMs: 30_000, stashed: false, writes: 0 },
  ])(
    "INV-7: starts no chunk write once the booking response arrives at the 30-second write deadline ($bookingMs ms)",
    async ({ bookingMs, stashed, writes }) => {
      const f = await clocked(open);
      let started = 0;
      const storage: KVStorage = {
        ...f.storage,
        async compareAndSet(key, expected, next, options) {
          const applied = await f.storage.compareAndSet(key, expected, next, options);
          if (key === stashLedgerKeys.ledger && entries(expected).length === 0) await f.tick(bookingMs);
          return applied;
        },
        async set(key, value, options) {
          started++;
          await f.storage.set(key, value, options);
        },
      };
      try {
        expect(await make(storage, 1, 2).stashResult("late", ["h", "x"], 900)).toBe(stashed);
        expect(started).toBe(writes);
        expect(await f.storage.get(chunk("late", 0))).toBe(stashed ? "h" : null);
        expect(await f.storage.get(chunk("late", 1))).toBe(stashed ? "x" : null);
      } finally {
        f.restore();
      }
    },
  );

  it("INV-7: proves a charge expired only when storage time reaches its deadline, however far ahead the caller is", async () => {
    const f = await clocked(open);
    const deadline = f.start + 60_000;
    try {
      expect(await make(f.storage).stashResult("first", ["x"], 60)).toBe(true);
      const charged = entries(await f.storage.get(stashLedgerKeys.ledger));
      expect(charged).toEqual([[await digest("first"), 1, deadline]]);
      await f.tick(60_000 - 1);
      f.skewCaller(1);
      expect(await make(f.storage).stashResult("early", ["x"], 60)).toBe(false);
      expect(await f.storage.get(stashExpiryKeys.deadline(deadline))).toBe("live");
      expect(entries(await f.storage.get(stashLedgerKeys.ledger))).toEqual(charged);
      await f.tick(1);
      f.skewCaller(0);
      expect(await f.storage.get(stashExpiryKeys.deadline(deadline))).toBeNull();
      expect(await make(f.storage).stashResult("on-time", ["x"], 60)).toBe(true);
      expect(entries(await f.storage.get(stashLedgerKeys.ledger))).toEqual([
        [await digest("on-time"), 1, deadline + 60_000],
      ]);
      expect(await f.storage.get(stashExpiryKeys.deadline(deadline))).toBeNull();
    } finally {
      f.restore();
    }
  });

  it("INV-7: expires the ledger row with its latest charge, whichever was booked last", async () => {
    const f = await clocked(open);
    try {
      expect(await make(f.storage, 2, 2).stashResult("long", ["x"], 900)).toBe(true);
      expect(await make(f.storage, 2, 2).stashResult("short", ["x"], 60)).toBe(true);
      await f.tick(TTL_MS - 1);
      expect(entries(await f.storage.get(stashLedgerKeys.ledger))).toEqual([
        [await digest("long"), 1, f.start + TTL_MS],
        [await digest("short"), 1, f.start + 60_000],
      ]);
      await f.tick(1);
      expect(await f.storage.get(stashLedgerKeys.ledger)).toBeNull();
    } finally {
      f.restore();
    }
  });

  it.each([
    { writeMs: 19_999, stashed: true },
    { writeMs: 20_000, stashed: false },
  ])(
    "INV-7: counts the 30-second write phase from booking, a 10-second booking response included ($writeMs ms header write)",
    async ({ writeMs, stashed }) => {
      const f = await clocked(open);
      const storage: KVStorage = {
        ...f.storage,
        async compareAndSet(key, expected, next, options) {
          const applied = await f.storage.compareAndSet(key, expected, next, options);
          if (key === stashLedgerKeys.ledger && entries(expected).length === 0) await f.tick(10_000);
          return applied;
        },
        async set(key, value, options) {
          await f.storage.set(key, value, options);
          if (key === chunk("slow")) await f.tick(writeMs);
        },
      };
      try {
        expect(await make(storage).stashResult("slow", ["x"], 900)).toBe(stashed);
        expect(await f.storage.get(chunk("slow"))).toBe(stashed ? "x" : null);
      } finally {
        f.restore();
      }
    },
  );
}
