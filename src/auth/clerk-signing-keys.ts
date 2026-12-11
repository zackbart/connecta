import { Cause, Duration, Effect, Exit } from "effect";
import { isRecord } from "../json-record.js";
import { detach, fromSignal, runEdge } from "../runtime/run.js";
import { Settlement } from "../runtime/settlement.js";
import { authCall, authFlow, authProgram, registerAuth } from "./native.js";

const KEY_SET_LIFETIME_MS = 300_000;
const UNKNOWN_KID_REFETCH_MS = 30_000;
const FAILED_FETCH_PAUSE_MS = 1_000;
const FETCH_DEADLINE_MS = 10_000;
const FETCH_ABANDON_MS = FAILED_FETCH_PAUSE_MS + FETCH_DEADLINE_MS + 1_000;

interface Instant {
  readonly wall: number;
  readonly elapsed: number;
}

function instant(): Instant {
  return { wall: Date.now(), elapsed: performance.now() };
}

function readable(at: Instant): boolean {
  return Number.isFinite(at.wall) && Number.isFinite(at.elapsed);
}

function within(since: Instant | undefined, at: Instant, windowMs: number): boolean {
  if (!since) return false;
  const wall = at.wall - since.wall;
  const elapsed = at.elapsed - since.elapsed;
  return wall >= 0 && wall < windowMs && elapsed >= 0 && elapsed < windowMs;
}

function isSigningKey(value: unknown): value is JsonWebKey & { readonly kid: string } {
  return isRecord(value) && typeof value.kid === "string" && value.kid !== "" && typeof value.kty === "string";
}

function keySet(answer: unknown): ReadonlyMap<string, JsonWebKey> {
  const keys = new Map<string, JsonWebKey>();
  const listed: unknown[] = isRecord(answer) && Array.isArray(answer.keys) ? answer.keys : [];
  for (const key of listed) {
    if (!isSigningKey(key)) continue;
    if (keys.has(key.kid)) throw new Error("Clerk signing key set invalid");
    keys.set(key.kid, key);
  }
  if (keys.size === 0) throw new Error("Clerk signing key set invalid");
  return keys;
}

function pauseAfter(failure: unknown): number {
  return isRecord(failure) && typeof failure.retryMs === "number" ? failure.retryMs : FAILED_FETCH_PAUSE_MS;
}

type KeySetRead = (signal: AbortSignal) => Promise<unknown>;

type FetchTracker = (settled: Promise<void>) => void;

export interface ClerkSigningKeys {
  key(kid: unknown, signal: AbortSignal, track: FetchTracker): Promise<JsonWebKey | undefined>;
}

interface Fetching {
  readonly started: Instant;
  readonly outcomes: Settlement<void, unknown>[];
}

export function clerkSigningKeys(read: KeySetRead): ClerkSigningKeys {
  let trusted: { readonly keys: ReadonlyMap<string, JsonWebKey>; readonly fetched: Instant } | undefined;
  let lastFetch: Instant | undefined;
  let pause: { readonly since: Instant; readonly ms: number } | undefined;
  let fetching: Fetching | undefined;

  const current = (at: Instant) =>
    trusted && within(trusted.fetched, at, KEY_SET_LIFETIME_MS) ? trusted.keys : undefined;

  const pauseLeft = (at: Instant) =>
    pause && within(pause.since, at, pause.ms)
      ? pause.ms - Math.min(at.wall - pause.since.wall, at.elapsed - pause.since.elapsed)
      : 0;

  function start(at: Instant, waitMs: number, track: FetchTracker): Fetching {
    const started: Fetching = {
      started: at,
      outcomes: [new Settlement<void, unknown>(), ...(fetching?.outcomes ?? [])],
    };
    fetching = started;
    lastFetch = at;
    const read$ = Effect.suspend(() => authCall<unknown>(read, [AbortSignal.timeout(FETCH_DEADLINE_MS)]));
    const fetched = (waitMs > 0 ? Effect.sleep(Duration.millis(waitMs)).pipe(Effect.andThen(read$)) : read$).pipe(
      Effect.flatMap((answer) => Effect.try({ try: () => keySet(answer), catch: (error) => error })),
      Effect.onExit((exit) =>
        Effect.sync(() => {
          if (fetching !== started) return;
          fetching = undefined;
          if (Exit.isSuccess(exit)) trusted = { keys: exit.value, fetched: started.started };
          else pause = { since: instant(), ms: pauseAfter(Cause.squash(exit.cause)) };
          const outcome = Exit.isSuccess(exit) ? Exit.void : Exit.fail(new Error("Clerk signing keys unavailable"));
          for (const waiting of started.outcomes) waiting.settle(outcome);
        }),
      ),
    );
    track(detach(fetched));
    return started;
  }

  function key(kid: unknown, signal: AbortSignal, track: FetchTracker): Promise<JsonWebKey | undefined> {
    return runEdge(authProgram<JsonWebKey | undefined>(keyNative, [kid, signal, track]));
  }
  const keyNative = /* @__PURE__ */ registerAuth(
    key,
    function (kid: unknown, signal: AbortSignal, track: FetchTracker) {
      return authFlow<JsonWebKey | undefined>(function* () {
        const at = instant();
        if (typeof kid !== "string" || kid === "" || !readable(at)) return undefined;
        const keys = current(at);
        const cached = keys?.get(kid);
        if (cached) return cached;
        const joined = fetching && within(fetching.started, at, FETCH_ABANDON_MS) ? fetching : undefined;
        if (!joined && keys && within(lastFetch, at, UNKNOWN_KID_REFETCH_MS)) return undefined;
        const waitMs = pauseLeft(at);
        if (!joined && waitMs > FAILED_FETCH_PAUSE_MS) return undefined;
        const awaited = joined ?? start(at, waitMs, track);
        try {
          (yield Effect.raceFirst(awaited.outcomes[0]!.wait(), fromSignal(signal))) as void;
        } catch {
          return undefined;
        }
        const after = instant();
        return readable(after) ? current(after)?.get(kid) : undefined;
      });
    },
  );
  return { key };
}
