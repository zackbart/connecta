import { type Claims, fetchJwks, type JwksKeys, type KeyLookup, type KeyResolver } from "@zackbart/edge-auth";
import { Duration, Effect, Exit } from "effect";
import { detach, fromSignal, runEdge } from "../runtime/run.js";
import { Settlement } from "../runtime/settlement.js";
import { authCall, AuthenticationWork, authFlow, authProgram, authValue, registerAuth } from "./native.js";

const CACHE_MS = 300_000;
const REFRESH_MS = 30_000;
const FETCH_DEADLINE_MS = 4_000;
const RETRY_MS = 1_000;
const SKEW_SECONDS = 30;

/** Unexpired `exp` after a finite `iat`, an `iat` and optional `nbf` within thirty seconds of skew, and `nbf` before `exp`. */
export function validJwtTime(c: Claims): boolean {
  const now = Date.now() / 1000;
  return (
    typeof c.exp === "number" &&
    Number.isFinite(c.exp) &&
    typeof c.iat === "number" &&
    Number.isFinite(c.iat) &&
    c.exp > c.iat &&
    c.exp > now &&
    c.iat <= now + SKEW_SECONDS &&
    (c.nbf === undefined ||
      (typeof c.nbf === "number" && Number.isFinite(c.nbf) && c.nbf <= now + SKEW_SECONDS && c.nbf < c.exp))
  );
}

function readKeys(url: string): Promise<JwksKeys> {
  return runEdge(authProgram<JwksKeys>(readKeysNative, [url]));
}
const readKeysNative = /* @__PURE__ */ registerAuth(readKeys, function (url: string) {
  return Effect.flatMap(Effect.serviceOption(AuthenticationWork), (work) =>
    authValue<JwksKeys | undefined>(() =>
      fetchJwks(url, {
        timeoutMs: FETCH_DEADLINE_MS,
        ...(work._tag === "Some" ? { waitUntil: (settled: Promise<void>) => work.value.track(settled) } : {}),
      }),
    ).pipe(Effect.flatMap((keys) => (keys ? Effect.succeed(keys) : Effect.fail(new Error("JWKS unavailable"))))),
  );
});

interface Deadline {
  readonly wall: number;
  readonly elapsed: number;
}

function deadlineIn(ms: number): Deadline {
  return { wall: Date.now() + ms, elapsed: performance.now() + ms };
}

function remainingMs(deadline: Deadline | undefined): number {
  return deadline ? Math.min(deadline.wall - Date.now(), deadline.elapsed - performance.now()) : 0;
}

export type JwksLookup = (kid: string, signal: AbortSignal) => Promise<CryptoKey | undefined>;

/**
 * One bounded public-key cache for one JWKS URL. Keys live five minutes. An
 * unknown `kid` against a fresh cache refreshes at most once every thirty
 * seconds. At most one fetch runs at a time, and every caller that needs the
 * set while it runs waits for that fetch under its own signal; only plain key
 * data and the outcome cross between requests. A failed fetch fails all of
 * its waiters together, and the next fetch starts no sooner than one second
 * after it, joined by everyone who arrives meanwhile. Each fetch runs to
 * completion under its own four-second deadline: a caller that leaves stops
 * waiting but neither cancels nor discards it, so disconnects cannot start
 * fetches faster than these bounds. A fetch still unsettled a second past its
 * deadline on the monotonic clock is replaced: its waiters wait for the
 * replacement, and its own late outcome is discarded. The lookup resolves the
 * key, or undefined for an unknown `kid`; it throws when it cannot read the set.
 * The five-minute, thirty-second and one-second periods each end after their
 * length on the monotonic clock, or sooner once the wall clock passes their end;
 * the one-second wait is fixed when the next fetch is scheduled.
 */
export function jwksKeys(url: string): JwksLookup {
  let cache: { expires: Deadline; keys: JwksKeys } | undefined;
  let refreshAfter: Deadline | undefined;
  let retryAfter: Deadline | undefined;
  let pending: { outcomes: Settlement<void, unknown>[]; abandonAfter: number } | undefined;

  function load(signal: AbortSignal): Promise<void> {
    return runEdge(authProgram<void>(loadNative, [signal]));
  }
  const loadNative = /* @__PURE__ */ registerAuth(load, function (signal: AbortSignal) {
    return Effect.flatMap(Effect.serviceOption(AuthenticationWork), (work) =>
      Effect.suspend(() => {
        if (signal.aborted) return Effect.fail(signal.reason);
        const elapsed = performance.now();
        const superseded = pending && elapsed > pending.abandonAfter ? pending.outcomes : [];
        if (superseded.length > 0) pending = undefined;
        if (!pending) {
          const delay = Math.max(0, remainingMs(retryAfter));
          const outcome = new Settlement<void, unknown>();
          const started = {
            outcomes: [outcome, ...superseded],
            abandonAfter: elapsed + delay + FETCH_DEADLINE_MS + 1_000,
          };
          pending = started;
          const read = authCall<JwksKeys>(readKeys, [url]);
          const fetched = (delay > 0 ? Effect.sleep(Duration.millis(delay)).pipe(Effect.andThen(read)) : read).pipe(
            Effect.onExit((exit) =>
              Effect.sync(() => {
                if (pending !== started) return;
                pending = undefined;
                if (Exit.isSuccess(exit)) cache = { expires: deadlineIn(CACHE_MS), keys: exit.value };
                else retryAfter = deadlineIn(RETRY_MS);
                const result = Exit.isSuccess(exit) ? Exit.void : Exit.fail(new Error("JWKS unavailable"));
                for (const waiting of started.outcomes) waiting.settle(result);
              }),
            ),
          );
          const settlement = detach(
            work._tag === "Some" ? fetched.pipe(Effect.provideService(AuthenticationWork, work.value)) : fetched,
          );
          if (work._tag === "Some") work.value.track(settlement);
        }
        return Effect.raceAllFirst([pending.outcomes[0]!.wait(), fromSignal(signal)]);
      }),
    );
  });

  function key(kid: string, signal: AbortSignal): Promise<CryptoKey | undefined> {
    return runEdge(authProgram<CryptoKey | undefined>(keyNative, [kid, signal]));
  }
  const keyNative = /* @__PURE__ */ registerAuth(key, function (kid: string, signal: AbortSignal) {
    return authFlow<CryptoKey | undefined>(function* () {
      const fresh = cache && remainingMs(cache.expires) > 0;
      if (!fresh) (yield authCall(load, [signal])) as void;
      let found = cache?.keys.get(kid);
      if (!found && fresh && remainingMs(refreshAfter) <= 0) {
        refreshAfter = deadlineIn(REFRESH_MS);
        (yield authCall(load, [signal])) as void;
        found = cache?.keys.get(kid);
      }
      return found;
    });
  });
  return key;
}

export function keyResolver(keys: JwksLookup, signal: AbortSignal): Effect.Effect<KeyResolver> {
  return Effect.map(Effect.serviceOption(AuthenticationWork), (work) => (kid: string): Promise<KeyLookup> => {
    const lookup = authCall<CryptoKey | undefined>(keys, [kid, signal]).pipe(
      Effect.map((key): KeyLookup => (key ? { kind: "key", key } : { kind: "unknown" })),
      Effect.catch(() => Effect.succeed<KeyLookup>({ kind: "unavailable" })),
    );
    return runEdge(work._tag === "Some" ? lookup.pipe(Effect.provideService(AuthenticationWork, work.value)) : lookup);
  });
}
