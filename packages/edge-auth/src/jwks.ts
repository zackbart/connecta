import { importRs256Key, readClock } from "./jwt.js";

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export const jwksTtlMs = 10 * 60_000;
export const jwksMaxStaleMs = 60 * 60_000;
export const jwksRefetchAfterMs = 30_000;
export const jwksRetryAfterMs = 30_000;
export const defaultJwksTimeoutMs = 5_000;
export const maxJwksBytes = 65_536;
export const maxJwksKeys = 16;

export interface KeySource {
  readonly url: string;
  readonly fetch?: FetchLike | undefined;
  readonly timeoutMs?: number | undefined;
  readonly now: () => number;
}

export type KeyLookup =
  | { readonly kind: "key"; readonly key: CryptoKey }
  | { readonly kind: "unknown" }
  | { readonly kind: "unavailable" };

/**
 * Finds the verification key for a token's `kid`, in place of the shared JWKS cache: `unknown` when the keys in hand
 * have no such key, `unavailable` when they could not be read. It must not throw.
 */
export type KeyResolver = (kid: string) => Promise<KeyLookup>;

export type JwksKeys = ReadonlyMap<string, CryptoKey>;

export const lookupKey = (resolve: KeyResolver, kid: string): Promise<KeyLookup> =>
  Promise.resolve()
    .then(() => resolve(kid))
    .then((lookup) =>
      lookup?.kind === "key" || lookup?.kind === "unknown" ? lookup : { kind: "unavailable" as const },
    )
    .catch(() => ({ kind: "unavailable" as const }));

export interface FetchJwksOptions {
  /** How the JWKS is fetched (default `globalThis.fetch`). */
  readonly fetch?: FetchLike | undefined;
  /** Deadline of the fetch including its body, in ms (default `defaultJwksTimeoutMs`). */
  readonly timeoutMs?: number | undefined;
  /**
   * Receives a promise that settles once the fetch itself and any body cancellation have settled, which can be after
   * the deadline answers: pass the runtime's `waitUntil` to keep that work alive. It never rejects.
   */
  readonly waitUntil?: ((settled: Promise<void>) => unknown) | undefined;
}

type Keys = JwksKeys;

interface Instant {
  readonly wall: number;
  readonly elapsed: number;
}

interface JwksState {
  readonly keys: Keys | undefined;
  readonly fetchedAt: Instant | undefined;
  readonly keysAttempt: number;
  readonly admittedAt: Instant;
  readonly admittedAttempt: number;
  readonly inFlightUntil: Instant;
  readonly settledAttempt: number;
  readonly failedAt: Instant | undefined;
  readonly failedAttempt: number;
}

// Upstream: https://developers.cloudflare.com/workers/observability/errors/#the-script-will-never-generate-a-response-errors workerd cancels a request awaiting a fetch another request started, so each caller fetches for itself and only plain values are shared.
const cache = new Map<string, JwksState>();

export const clearJwksCache = (): void => {
  cache.clear();
};

/**
 * The usable RS256 signature keys of a JWKS document, or undefined when it has none, lists more than `maxJwksKeys`
 * keys, or names one `kid` for two usable keys.
 */
export const importJwks = async (body: unknown): Promise<JwksKeys | undefined> => {
  const list = typeof body === "object" && body !== null ? (body as { readonly keys?: unknown }).keys : undefined;
  if (!Array.isArray(list) || list.length > maxJwksKeys) return undefined;
  const keys = new Map<string, CryptoKey>();
  for (const jwk of list) {
    const imported = await importRs256Key(jwk);
    if (imported === undefined) continue;
    if (keys.has(imported[0])) return undefined;
    keys.set(imported[0], imported[1]);
  }
  return keys.size > 0 ? keys : undefined;
};

const maxTimerMs = 2_147_483_647;

const timeoutOf = (source: { readonly timeoutMs?: number | undefined }): number =>
  typeof source.timeoutMs === "number" && !Number.isNaN(source.timeoutMs)
    ? Math.min(Math.max(source.timeoutMs, 0), maxTimerMs)
    : defaultJwksTimeoutMs;

const readBounded = async (response: Response, signal: AbortSignal): Promise<Uint8Array | undefined> => {
  const declared = Number(response.headers.get("content-length") ?? "0");
  if (!(declared <= maxJwksBytes) || response.body === null) {
    await response.body?.cancel().catch(() => undefined);
    return undefined;
  }
  const reader = response.body.getReader();
  let cancelling: Promise<void> | undefined;
  const cancel = (): Promise<void> =>
    (cancelling ??= reader.cancel().then(
      () => undefined,
      () => undefined,
    ));
  const cancelOnAbort = () => void cancel();
  signal.addEventListener("abort", cancelOnAbort, { once: true });
  const chunks: Array<Uint8Array> = [];
  let size = 0;
  try {
    for (;;) {
      if (signal.aborted) return undefined;
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxJwksBytes) return undefined;
      chunks.push(value);
    }
  } finally {
    signal.removeEventListener("abort", cancelOnAbort);
    await cancel();
  }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
};

/**
 * One JWKS fetch, with no cache: the keys `importJwks` accepts, or undefined for any failure. The deadline covers the
 * response and its body, aborting the fetch when it passes even if `fetch` ignores the signal. Redirects are refused and
 * the body is capped at `maxJwksBytes`. Never rejects.
 */
export const fetchJwks = async (url: string, options: FetchJwksOptions = {}): Promise<JwksKeys | undefined> => {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve(undefined);
    }, timeoutOf(options));
  });
  const work = (async (): Promise<Keys | undefined> => {
    const fetchImpl = options.fetch ?? ((input: string, init?: RequestInit) => globalThis.fetch(input, init));
    const response = await fetchImpl(url, {
      headers: { accept: "application/json" },
      redirect: "manual",
      signal: controller.signal,
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return undefined;
    }
    const body = await readBounded(response, controller.signal);
    if (body === undefined) return undefined;
    return importJwks(JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(body)));
  })().catch(() => undefined);
  try {
    const kept: unknown = options.waitUntil?.(work.then(() => undefined));
    void Promise.resolve(kept).catch(() => undefined);
  } catch {}
  try {
    return await Promise.race([work, deadline]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    controller.abort();
  }
};

const instant = (wall: number): Instant => ({ wall, elapsed: performance.now() });

const plus = (start: Instant, ms: number): Instant => ({ wall: start.wall + ms, elapsed: start.elapsed + ms });

const later = (a: Instant, b: Instant): Instant => ({
  wall: Math.max(a.wall, b.wall),
  elapsed: Math.max(a.elapsed, b.elapsed),
});

const before = (end: Instant, at: Instant): boolean => Math.min(end.wall - at.wall, end.elapsed - at.elapsed) > 0;

const within = (start: Instant | undefined, ms: number, at: Instant): boolean =>
  start !== undefined && before(plus(start, ms), at);

const isFresh = (state: JwksState | undefined, at: Instant): boolean => within(state?.fetchedAt, jwksTtlMs, at);

const heldKey = (state: JwksState | undefined, kid: string, at: Instant): CryptoKey | undefined =>
  within(state?.fetchedAt, jwksMaxStaleMs, at) ? state?.keys?.get(kid) : undefined;

const refreshInFlight = (state: JwksState, at: Instant): boolean =>
  state.admittedAttempt > state.settledAttempt && before(state.inFlightUntil, at);

const emptyState = (admittedAt: Instant, admittedAttempt: number): JwksState => ({
  keys: undefined,
  fetchedAt: undefined,
  keysAttempt: 0,
  admittedAt,
  admittedAttempt,
  inFlightUntil: admittedAt,
  settledAttempt: 0,
  failedAt: undefined,
  failedAttempt: 0,
});

const admit = (source: KeySource, at: Instant): number => {
  const current = cache.get(source.url);
  const attempt = (current?.admittedAttempt ?? 0) + 1;
  const base = current ?? emptyState(at, 0);
  cache.set(source.url, {
    ...base,
    admittedAt: later(base.admittedAt, at),
    admittedAttempt: attempt,
    inFlightUntil: later(base.inFlightUntil, plus(at, timeoutOf(source))),
  });
  return attempt;
};

const settle = (
  url: string,
  attempt: number,
  startedAt: Instant,
  keys: Keys | undefined,
  settledAt: Instant,
): JwksState => {
  const current = cache.get(url);
  const base = current ?? emptyState(startedAt, attempt);
  const at = Number.isFinite(settledAt.wall) ? settledAt : startedAt;
  const settled = { ...base, settledAttempt: Math.max(base.settledAttempt, attempt) };
  const next: JwksState =
    keys !== undefined
      ? attempt <= base.keysAttempt
        ? settled
        : {
            ...settled,
            keys,
            fetchedAt: startedAt,
            keysAttempt: attempt,
            ...(attempt > base.failedAttempt ? { failedAt: undefined } : {}),
          }
      : attempt < base.keysAttempt
        ? settled
        : {
            ...settled,
            failedAt: base.failedAt === undefined ? at : later(base.failedAt, at),
            failedAttempt: Math.max(base.failedAttempt, attempt),
          };
  cache.set(url, next);
  return next;
};

const found = (key: CryptoKey | undefined, otherwise: KeyLookup): KeyLookup =>
  key === undefined ? otherwise : { kind: "key", key };

/**
 * The verification key for `kid` at `source.url`: cached keys serve for `jwksTtlMs`; an unknown `kid` refetches at
 * most every `jwksRefetchAfterMs`; a failed fetch waits `jwksRetryAfterMs` before the next one, and keys fetched
 * within `jwksMaxStaleMs` keep verifying meanwhile. Each period ends after its length on `performance.now()`, or
 * sooner once `source.now` passes its end. `unknown` only when keys in hand say there is no such key; `unavailable`
 * when we could not find out.
 */
export const keyFor = async (source: KeySource, kid: string): Promise<KeyLookup> => {
  const now = readClock(source.now);
  if (!Number.isFinite(now)) return { kind: "unavailable" };
  const at = instant(now);
  const state = cache.get(source.url);
  const fresh = isFresh(state, at);
  const held = heldKey(state, kid, at);
  if (held !== undefined && fresh) return { kind: "key", key: held };
  if (within(state?.failedAt, jwksRetryAfterMs, at)) return found(held, { kind: "unavailable" });
  if (state !== undefined && fresh && within(state.admittedAt, jwksRefetchAfterMs, at)) {
    return refreshInFlight(state, at) ? { kind: "unavailable" } : { kind: "unknown" };
  }
  const attempt = admit(source, at);
  const keys = await fetchJwks(source.url, source);
  const after = settle(source.url, attempt, at, keys, instant(readClock(source.now)));
  if (after.keysAttempt >= attempt) return found(after.keys?.get(kid), { kind: "unknown" });
  return found(heldKey(after, kid, instant(readClock(source.now))), { kind: "unavailable" });
};
