import assert from "node:assert/strict";
import { afterEach, beforeEach, test, vi } from "vitest";
import {
  type AccessResult,
  accessCertsUrl,
  clearJwksCache,
  createAccessVerifier,
  type FetchLike,
  fetchJwks,
  importJwks,
  jwksMaxStaleMs,
  jwksRefetchAfterMs,
  jwksRetryAfterMs,
  jwksTtlMs,
  maxJwksBytes,
  maxJwksKeys,
} from "../src/index.js";
import { clock, keysServer, makeKey, type SigningKey, sign } from "./issuer.js";

const teamDomain = "seraphim-studio.cloudflareaccess.com";
const issuer = `https://${teamDomain}`;
const audience = "aud-0123456789abcdef";
const certs = accessCertsUrl(teamDomain);

const keyA = await makeKey("access-a");
const keyB = await makeKey("access-b");
const keyC = await makeKey("access-c");

beforeEach(() => clearJwksCache());
afterEach(() => vi.restoreAllMocks());

const reason = (result: AccessResult): string => (result.ok ? "ok" : result.reason);

const claimsAt = (seconds: number) => ({
  iss: issuer,
  aud: [audience],
  sub: "sub-1",
  email: "zack@seraphim.studio",
  type: "app",
  nbf: seconds,
  exp: seconds + 4 * 3600,
});

interface Pending {
  readonly respond: (keys: ReadonlyArray<SigningKey> | "fail") => Promise<void>;
}

const gatedServer = () => {
  const arrived: Array<Pending> = [];
  const waiting: Array<(gate: Pending) => void> = [];
  let count = 0;
  const fetch: FetchLike = () => {
    count++;
    return new Promise<Response>((resolve) => {
      const gate: Pending = {
        respond: async (keys) =>
          resolve(
            keys === "fail"
              ? new Response("down", { status: 503 })
              : Response.json({ keys: keys.map((key) => key.jwk) }),
          ),
      };
      const waiter = waiting.shift();
      if (waiter === undefined) arrived.push(gate);
      else waiter(gate);
    });
  };
  const next = (): Promise<Pending> => {
    const gate = arrived.shift();
    return gate === undefined ? new Promise((resolve) => waiting.push(resolve)) : Promise.resolve(gate);
  };
  return { fetch, next, fetches: () => count };
};

test("stale keys stop verifying jwksMaxStaleMs after they were fetched, however the refresh fails", async () => {
  const time = clock();
  const server = keysServer(certs, [keyA]);
  const verifier = createAccessVerifier({ teamDomain, audience, fetch: server.fetch, now: time.now, timeoutMs: 100 });
  const token = await sign(keyA, claimsAt(time.seconds()));
  assert.equal(reason(await verifier.verify(token)), "ok");
  time.advance(jwksTtlMs);
  server.behavior = "fail";
  assert.equal(reason(await verifier.verify(token)), "ok");
  time.advance(jwksMaxStaleMs - jwksTtlMs - 1);
  assert.equal(reason(await verifier.verify(token)), "ok");
  time.advance(1);
  assert.equal(reason(await verifier.verify(token)), "keys_unavailable");
  time.advance(jwksRetryAfterMs);
  assert.equal(reason(await verifier.verify(token)), "keys_unavailable");
  server.behavior = "serve";
  time.advance(jwksRetryAfterMs);
  assert.equal(reason(await verifier.verify(token)), "ok");
});

test("an empty key set is an outage: the last keys verify until they are too old, never unknown_key", async () => {
  const time = clock();
  const server = keysServer(certs, [keyA]);
  const verifier = createAccessVerifier({ teamDomain, audience, fetch: server.fetch, now: time.now, timeoutMs: 100 });
  const token = await sign(keyA, claimsAt(time.seconds()));
  assert.equal(reason(await verifier.verify(token)), "ok");
  time.advance(jwksTtlMs);
  server.keys = [];
  assert.equal(reason(await verifier.verify(token)), "ok");
  assert.equal(reason(await verifier.verify(await sign(keyB, claimsAt(time.seconds())))), "keys_unavailable");
  time.advance(jwksMaxStaleMs - jwksTtlMs);
  assert.equal(reason(await verifier.verify(token)), "keys_unavailable");
  assert.equal(server.fetches(), 3);
});

test("a failed refresh never returns a key a concurrent successful refresh removed", async () => {
  const time = clock();
  const server = gatedServer();
  const verifier = createAccessVerifier({ teamDomain, audience, fetch: server.fetch, now: time.now, timeoutMs: 1_000 });
  const token = await sign(keyA, claimsAt(time.seconds()));
  const first = verifier.verify(token);
  await (await server.next()).respond([keyA]);
  assert.equal(reason(await first), "ok");
  time.advance(jwksTtlMs);
  const failing = verifier.verify(token);
  const failingFetch = await server.next();
  const succeeding = verifier.verify(token);
  await (await server.next()).respond([keyB]);
  assert.equal(reason(await succeeding), "unknown_key");
  await failingFetch.respond("fail");
  assert.equal(reason(await failing), "unknown_key");
  assert.equal(reason(await verifier.verify(await sign(keyB, claimsAt(time.seconds())))), "ok");
});

test("an older refresh that succeeds late answers from the newer keys", async () => {
  const time = clock();
  const server = gatedServer();
  const verifier = createAccessVerifier({ teamDomain, audience, fetch: server.fetch, now: time.now, timeoutMs: 1_000 });
  const token = await sign(keyA, claimsAt(time.seconds()));
  const older = verifier.verify(token);
  const olderFetch = await server.next();
  const newer = verifier.verify(token);
  await (await server.next()).respond([keyB]);
  assert.equal(reason(await newer), "unknown_key");
  await olderFetch.respond([keyA]);
  assert.equal(reason(await older), "unknown_key");
});

test("concurrent unknown kids share one refetch per interval; while it runs they are keys_unavailable", async () => {
  const time = clock();
  const server = gatedServer();
  const verifier = createAccessVerifier({ teamDomain, audience, fetch: server.fetch, now: time.now, timeoutMs: 1_000 });
  const first = verifier.verify(await sign(keyA, claimsAt(time.seconds())));
  await (await server.next()).respond([keyA]);
  assert.equal(reason(await first), "ok");
  time.advance(jwksRefetchAfterMs);
  const unknown = await sign(keyC, claimsAt(time.seconds()));
  const refetching = verifier.verify(unknown);
  const refetch = await server.next();
  const during = await Promise.all([
    verifier.verify(unknown),
    verifier.verify(unknown),
    verifier.verify(await sign(keyB, claimsAt(time.seconds()))),
  ]);
  assert.deepEqual(during.map(reason), ["keys_unavailable", "keys_unavailable", "keys_unavailable"]);
  assert.equal(reason(await verifier.verify(await sign(keyA, claimsAt(time.seconds())))), "ok");
  assert.equal(server.fetches(), 2);
  await refetch.respond([keyA]);
  assert.equal(reason(await refetching), "unknown_key");
  assert.equal(reason(await verifier.verify(unknown)), "unknown_key");
  assert.equal(server.fetches(), 2);
});

test("a refetch that never settles stops holding back unknown kids after its deadline", async () => {
  const time = clock();
  const server = gatedServer();
  const verifier = createAccessVerifier({ teamDomain, audience, fetch: server.fetch, now: time.now, timeoutMs: 1_000 });
  const first = verifier.verify(await sign(keyA, claimsAt(time.seconds())));
  await (await server.next()).respond([keyA]);
  assert.equal(reason(await first), "ok");
  time.advance(jwksRefetchAfterMs);
  const unknown = await sign(keyC, claimsAt(time.seconds()));
  const refetching = verifier.verify(unknown);
  const refetch = await server.next();
  time.advance(1_000);
  assert.equal(reason(await verifier.verify(unknown)), "unknown_key");
  assert.equal(server.fetches(), 2);
  await refetch.respond([keyA]);
  assert.equal(reason(await refetching), "unknown_key");
});

test("a shorter caller deadline never ends another caller's refresh early", async () => {
  const time = clock();
  const server = gatedServer();
  const patient = createAccessVerifier({ teamDomain, audience, fetch: server.fetch, now: time.now, timeoutMs: 10_000 });
  const hurried = createAccessVerifier({ teamDomain, audience, fetch: server.fetch, now: time.now, timeoutMs: 100 });
  const first = patient.verify(await sign(keyA, claimsAt(time.seconds())));
  await (await server.next()).respond([keyA]);
  assert.equal(reason(await first), "ok");
  time.advance(jwksRefetchAfterMs);
  const unknown = await sign(keyC, claimsAt(time.seconds()));
  const refetching = patient.verify(unknown);
  const refetch = await server.next();
  time.advance(1_000);
  assert.equal(reason(await hurried.verify(unknown)), "keys_unavailable");
  assert.equal(server.fetches(), 2);
  time.advance(9_000);
  assert.equal(reason(await hurried.verify(unknown)), "unknown_key");
  await refetch.respond([keyA, keyC]);
  assert.equal(reason(await refetching), "ok");
  assert.equal(reason(await hurried.verify(unknown)), "ok");
  assert.equal(server.fetches(), 2);
});

test("a hurried refresh holds back unknown kids only until its own deadline", async () => {
  const time = clock();
  const server = gatedServer();
  const patient = createAccessVerifier({ teamDomain, audience, fetch: server.fetch, now: time.now, timeoutMs: 10_000 });
  const hurried = createAccessVerifier({ teamDomain, audience, fetch: server.fetch, now: time.now, timeoutMs: 1_000 });
  const first = patient.verify(await sign(keyA, claimsAt(time.seconds())));
  await (await server.next()).respond([keyA]);
  assert.equal(reason(await first), "ok");
  time.advance(jwksRefetchAfterMs);
  const unknown = await sign(keyC, claimsAt(time.seconds()));
  const refetching = hurried.verify(unknown);
  const refetch = await server.next();
  time.advance(999);
  assert.equal(reason(await patient.verify(unknown)), "keys_unavailable");
  time.advance(1);
  assert.equal(reason(await patient.verify(unknown)), "unknown_key");
  await refetch.respond([keyA]);
  assert.equal(reason(await refetching), "unknown_key");
});

const twoClocks = () => {
  const wall = clock();
  let elapsed = 5_000;
  vi.spyOn(performance, "now").mockImplementation(() => elapsed);
  return {
    now: wall.now,
    seconds: wall.seconds,
    setWall: (step: number) => wall.advance(step),
    pass: (ms: number) => {
      wall.advance(ms);
      elapsed += ms;
    },
  };
};

type Phase = "held" | "ended";

const acrossTheEnd = async (
  time: ReturnType<typeof twoClocks>,
  step: number,
  held: number | undefined,
  probe: (phase: Phase) => Promise<void>,
): Promise<void> => {
  time.setWall(step);
  if (held !== undefined) {
    time.pass(held);
    await probe("held");
    time.pass(1);
  }
  await probe("ended");
};

test.each([
  ["set back twenty minutes", -1_200_000, 599_999],
  ["left alone", 0, 599_999],
  ["set forward to a millisecond before the end", 599_999, 0],
  ["set forward past the end", 1_200_000, undefined],
])(
  "fetched keys serve for ten minutes of elapsed time, ending sooner once the wall clock passes that end, with the wall clock %s",
  async (_wall, step, held) => {
    const time = twoClocks();
    const server = keysServer(certs, [keyA]);
    const verifier = createAccessVerifier({ teamDomain, audience, fetch: server.fetch, now: time.now, timeoutMs: 100 });
    assert.equal(reason(await verifier.verify(await sign(keyA, claimsAt(time.seconds())))), "ok");
    await acrossTheEnd(time, step, held, async (phase) => {
      assert.equal(reason(await verifier.verify(await sign(keyA, claimsAt(time.seconds())))), "ok");
      assert.equal(server.fetches(), phase === "held" ? 1 : 2);
    });
  },
);

test.each([
  ["set back two hours", -7_200_000, 3_599_999],
  ["left alone", 0, 3_599_999],
  ["set forward to a millisecond before the end", 3_599_999, 0],
  ["set forward past the end", 7_200_000, undefined],
])(
  "while fetches fail, fetched keys keep verifying for an hour of elapsed time, ending sooner once the wall clock passes that end, with the wall clock %s",
  async (_wall, step, held) => {
    const time = twoClocks();
    const server = keysServer(certs, [keyA]);
    const verifier = createAccessVerifier({ teamDomain, audience, fetch: server.fetch, now: time.now, timeoutMs: 100 });
    assert.equal(reason(await verifier.verify(await sign(keyA, claimsAt(time.seconds())))), "ok");
    server.behavior = "fail";
    await acrossTheEnd(time, step, held, async (phase) => {
      const token = await sign(keyA, claimsAt(time.seconds()));
      assert.equal(reason(await verifier.verify(token)), phase === "held" ? "ok" : "keys_unavailable");
    });
    assert.equal(server.fetches(), 2);
  },
);

test.each([
  ["set back two hours, a millisecond before the end", -7_200_000, 999, "ok"],
  ["set back two hours, at the end", -7_200_000, 1_000, "keys_unavailable"],
  ["set forward to a millisecond before the end", 999, 0, "ok"],
  ["set forward to the end", 1_000, 0, "keys_unavailable"],
])(
  "fetched keys stop verifying an hour of elapsed time after they were fetched, or sooner once the wall clock passes that end, when the hour ends during a failing refresh, with the wall clock %s",
  async (_wall, step, elapsed, expected) => {
    const time = twoClocks();
    const server = gatedServer();
    const verifier = createAccessVerifier({
      teamDomain,
      audience,
      fetch: server.fetch,
      now: time.now,
      timeoutMs: 10_000,
    });
    const token = await sign(keyA, claimsAt(time.seconds() - 7_200));
    const first = verifier.verify(token);
    await (await server.next()).respond([keyA]);
    assert.equal(reason(await first), "ok");
    time.pass(3_599_000);
    const refreshing = verifier.verify(token);
    const refresh = await server.next();
    time.setWall(step);
    time.pass(elapsed);
    await refresh.respond("fail");
    assert.equal(reason(await refreshing), expected);
    assert.equal(server.fetches(), 2);
  },
);

test.each([
  ["set back a minute", -60_000, 29_999],
  ["left alone", 0, 29_999],
  ["set forward to a millisecond before the end", 29_999, 0],
  ["set forward past the end", 60_000, undefined],
])(
  "a failed fetch holds off the next one for 30 s of elapsed time from its failure, ending sooner once the wall clock passes that end, with the wall clock %s",
  async (_wall, step, held) => {
    const time = twoClocks();
    const server = keysServer(certs, [keyA]);
    const failing = gatedServer();
    const fetch: FetchLike = (input, init) =>
      failing.fetches() === 0 ? failing.fetch(input, init) : server.fetch(input, init);
    const verifier = createAccessVerifier({ teamDomain, audience, fetch, now: time.now, timeoutMs: 10_000 });
    const first = verifier.verify(await sign(keyA, claimsAt(time.seconds())));
    const fetching = await failing.next();
    time.pass(5_000);
    await fetching.respond("fail");
    assert.equal(reason(await first), "keys_unavailable");
    await acrossTheEnd(time, step, held, async (phase) => {
      const token = await sign(keyA, claimsAt(time.seconds()));
      assert.equal(reason(await verifier.verify(token)), phase === "held" ? "keys_unavailable" : "ok");
      assert.equal(server.fetches(), phase === "held" ? 0 : 1);
    });
  },
);

test.each([
  ["set back a minute", -60_000, 29_999],
  ["left alone", 0, 29_999],
  ["set forward to a millisecond before the end", 29_999, 0],
  ["set forward past the end", 60_000, undefined],
])(
  "a refetch for an unknown kid holds off the next for 30 s of elapsed time, ending sooner once the wall clock passes that end, with the wall clock %s",
  async (_wall, step, held) => {
    const time = twoClocks();
    const server = keysServer(certs, [keyA]);
    const verifier = createAccessVerifier({ teamDomain, audience, fetch: server.fetch, now: time.now, timeoutMs: 100 });
    assert.equal(reason(await verifier.verify(await sign(keyA, claimsAt(time.seconds())))), "ok");
    time.pass(30_000);
    assert.equal(reason(await verifier.verify(await sign(keyC, claimsAt(time.seconds())))), "unknown_key");
    assert.equal(server.fetches(), 2);
    await acrossTheEnd(time, step, held, async (phase) => {
      assert.equal(reason(await verifier.verify(await sign(keyC, claimsAt(time.seconds())))), "unknown_key");
      assert.equal(server.fetches(), phase === "held" ? 2 : 3);
    });
  },
);

test("a refetch admitted after the wall clock was set back holds off the next for 30 s of elapsed time", async () => {
  const time = twoClocks();
  const server = keysServer(certs, [keyA]);
  const verifier = createAccessVerifier({ teamDomain, audience, fetch: server.fetch, now: time.now, timeoutMs: 100 });
  assert.equal(reason(await verifier.verify(await sign(keyA, claimsAt(time.seconds())))), "ok");
  time.setWall(-3_600_000);
  time.pass(30_000);
  const unknown = await sign(keyC, claimsAt(time.seconds()));
  assert.equal(reason(await verifier.verify(unknown)), "unknown_key");
  assert.equal(server.fetches(), 2);
  time.pass(29_999);
  assert.equal(reason(await verifier.verify(unknown)), "unknown_key");
  assert.equal(server.fetches(), 2);
  time.pass(1);
  assert.equal(reason(await verifier.verify(unknown)), "unknown_key");
  assert.equal(server.fetches(), 3);
});

test.each([
  ["set back twenty seconds", -20_000, 9_999],
  ["left alone", 0, 9_999],
  ["set forward to a millisecond before the end", 9_999, 0],
  ["set forward past the end", 20_000, undefined],
])(
  "a running refetch holds back unknown kids for its timeout of elapsed time, ending sooner once the wall clock passes that end, with the wall clock %s",
  async (_wall, step, held) => {
    const time = twoClocks();
    const server = gatedServer();
    const verifier = createAccessVerifier({
      teamDomain,
      audience,
      fetch: server.fetch,
      now: time.now,
      timeoutMs: 10_000,
    });
    const first = verifier.verify(await sign(keyA, claimsAt(time.seconds())));
    await (await server.next()).respond([keyA]);
    assert.equal(reason(await first), "ok");
    time.pass(30_000);
    const unknown = await sign(keyC, claimsAt(time.seconds()));
    const refetching = verifier.verify(unknown);
    const refetch = await server.next();
    await acrossTheEnd(time, step, held, async (phase) => {
      const token = await sign(keyC, claimsAt(time.seconds()));
      assert.equal(reason(await verifier.verify(token)), phase === "held" ? "keys_unavailable" : "unknown_key");
    });
    assert.equal(server.fetches(), 2);
    await refetch.respond([keyA]);
    assert.equal(reason(await refetching), "unknown_key");
  },
);

test.each([
  ["set back a minute", -60_000, 9_999],
  ["left alone", 0, 9_999],
  ["set forward to a millisecond before the end", 9_999, 0],
  ["set forward past the end", 15_000, undefined],
])(
  "a shorter refetch admitted while a longer one runs holds back unknown kids until the longer one's timeout of elapsed time, ending sooner once the wall clock passes that end, with the wall clock %s",
  async (_wall, step, held) => {
    const time = twoClocks();
    const server = gatedServer();
    const patient = createAccessVerifier({
      teamDomain,
      audience,
      fetch: server.fetch,
      now: time.now,
      timeoutMs: 50_000,
    });
    const hurried = createAccessVerifier({
      teamDomain,
      audience,
      fetch: server.fetch,
      now: time.now,
      timeoutMs: 10_000,
    });
    const first = patient.verify(await sign(keyA, claimsAt(time.seconds())));
    await (await server.next()).respond([keyA]);
    assert.equal(reason(await first), "ok");
    time.pass(30_000);
    const longer = patient.verify(await sign(keyC, claimsAt(time.seconds())));
    const longerFetch = await server.next();
    time.pass(30_000);
    const shorter = hurried.verify(await sign(keyC, claimsAt(time.seconds())));
    const shorterFetch = await server.next();
    time.pass(10_000);
    await acrossTheEnd(time, step, held, async (phase) => {
      const token = await sign(keyC, claimsAt(time.seconds()));
      assert.equal(reason(await hurried.verify(token)), phase === "held" ? "keys_unavailable" : "unknown_key");
    });
    assert.equal(server.fetches(), 3);
    await shorterFetch.respond([keyA]);
    await longerFetch.respond([keyA]);
    assert.equal(reason(await shorter), "unknown_key");
    assert.equal(reason(await longer), "unknown_key");
  },
);

const served =
  (body: BodyInit, init: ResponseInit = {}): FetchLike =>
  () =>
    Promise.resolve(new Response(body, init));

test("fetchJwks refuses redirects, oversized bodies, malformed JSON and error statuses", async () => {
  const jwks = { keys: [keyA.jwk] };
  assert.equal((await fetchJwks(certs, { fetch: served(JSON.stringify(jwks)) }))?.size, 1);
  let redirect: string | undefined;
  const redirecting: FetchLike = (_input, init) => {
    redirect = init?.redirect;
    return Promise.resolve(new Response(null, { status: 302, headers: { location: "https://evil.example/certs" } }));
  };
  assert.equal(await fetchJwks(certs, { fetch: redirecting }), undefined);
  assert.equal(redirect, "manual");
  const padded = JSON.stringify({ ...jwks, padding: "p".repeat(maxJwksBytes) });
  assert.equal(await fetchJwks(certs, { fetch: served(padded) }), undefined);
  const undeclared = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(padded));
      controller.close();
    },
  });
  assert.equal(await fetchJwks(certs, { fetch: served(undeclared) }), undefined);
  assert.equal(
    await fetchJwks(certs, {
      fetch: served(JSON.stringify(jwks), { headers: { "content-length": String(maxJwksBytes + 1) } }),
    }),
    undefined,
  );
  assert.equal(await fetchJwks(certs, { fetch: served("{") }), undefined);
  assert.equal(await fetchJwks(certs, { fetch: served(JSON.stringify(jwks), { status: 500 }) }), undefined);
  assert.equal(await fetchJwks(certs, { fetch: () => Promise.reject(new Error("offline")) }), undefined);
  assert.equal(
    await fetchJwks(certs, { fetch: () => new Promise<Response>(() => undefined), timeoutMs: 20 }),
    undefined,
  );
});

test("fetchJwks answers at its deadline but hands waitUntil the fetch and body cancellation until they settle", async () => {
  let respond!: (response: Response) => void;
  let cancelled = 0;
  const stalled: FetchLike = () =>
    new Promise<Response>((resolve) => {
      respond = resolve;
    });
  const kept: Array<Promise<void>> = [];
  assert.equal(
    await fetchJwks(certs, { fetch: stalled, timeoutMs: 20, waitUntil: (settled) => void kept.push(settled) }),
    undefined,
  );
  assert.equal(kept.length, 1);
  let settled = false;
  void kept[0]!.then(() => {
    settled = true;
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(settled, false);
  respond(
    new Response(
      new ReadableStream({
        pull() {},
        cancel() {
          cancelled++;
        },
      }),
    ),
  );
  await kept[0];
  assert.equal(cancelled, 1);
  let finishCancel!: () => void;
  let cancelStarted = false;
  const slowCancel = new ReadableStream<Uint8Array>({
    pull() {
      return new Promise<void>(() => undefined);
    },
    cancel() {
      cancelStarted = true;
      return new Promise<void>((resolve) => {
        finishCancel = resolve;
      });
    },
  });
  const held: Array<Promise<void>> = [];
  const started = Date.now();
  assert.equal(
    await fetchJwks(certs, {
      fetch: served(slowCancel),
      timeoutMs: 20,
      waitUntil: (settled) => void held.push(settled),
    }),
    undefined,
  );
  assert.ok(Date.now() - started < 1_000);
  assert.equal(cancelStarted, true);
  let cancelSettled = false;
  void held[0]!.then(() => {
    cancelSettled = true;
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(cancelSettled, false);
  finishCancel();
  await held[0];
  assert.equal(
    (
      await fetchJwks(certs, {
        fetch: served(JSON.stringify({ keys: [keyA.jwk] })),
        waitUntil: () => {
          throw new Error("closed");
        },
      })
    )?.size,
    1,
  );
  const unhandled: Array<unknown> = [];
  const record = (error: unknown) => void unhandled.push(error);
  process.on("unhandledRejection", record);
  try {
    assert.equal(
      (
        await fetchJwks(certs, {
          fetch: served(JSON.stringify({ keys: [keyA.jwk] })),
          waitUntil: async () => {
            throw new Error("closed");
          },
        })
      )?.size,
      1,
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
  } finally {
    process.off("unhandledRejection", record);
  }
  assert.deepEqual(unhandled, []);
});

test("a clock or timeout that is not a finite number never reaches the shared cache, so refreshes stay throttled", async () => {
  const time = clock();
  let broken: "throw" | "infinite" | undefined;
  const now = (): number => {
    if (broken === "throw") throw new Error("clock");
    return broken === "infinite" ? Number.POSITIVE_INFINITY : time.now();
  };
  const server = gatedServer();
  const verifier = createAccessVerifier({ teamDomain, audience, fetch: server.fetch, now, timeoutMs: 1_000 });
  const first = verifier.verify(await sign(keyA, claimsAt(time.seconds())));
  await (await server.next()).respond([keyA]);
  assert.equal(reason(await first), "ok");
  time.advance(jwksRefetchAfterMs);
  const retired = await sign(keyC, claimsAt(time.seconds()));
  for (const reading of ["throw", "infinite"] as const) {
    broken = reading;
    assert.equal(reason(await verifier.verify(retired)), "keys_unavailable");
  }
  assert.equal(server.fetches(), 1);
  broken = undefined;
  const refetching = verifier.verify(retired);
  const refetch = await server.next();
  broken = "throw";
  await refetch.respond("fail");
  assert.equal(reason(await refetching), "keys_unavailable");
  broken = undefined;
  for (let lookup = 0; lookup < 3; lookup++) assert.equal(reason(await verifier.verify(retired)), "keys_unavailable");
  assert.equal(server.fetches(), 2);
  time.advance(jwksRetryAfterMs);
  const retrying = verifier.verify(retired);
  await (await server.next()).respond([keyA]);
  assert.equal(reason(await retrying), "unknown_key");
  for (let lookup = 0; lookup < 3; lookup++) assert.equal(reason(await verifier.verify(retired)), "unknown_key");
  assert.equal(server.fetches(), 3);

  clearJwksCache();
  const unbounded = createAccessVerifier({ teamDomain, audience, fetch: server.fetch, now, timeoutMs: Number.NaN });
  const patient = createAccessVerifier({ teamDomain, audience, fetch: server.fetch, now, timeoutMs: 10_000 });
  const seeded = unbounded.verify(await sign(keyA, claimsAt(time.seconds())));
  await (await server.next()).respond([keyA]);
  assert.equal(reason(await seeded), "ok");
  time.advance(jwksRefetchAfterMs);
  const unknown = await sign(keyC, claimsAt(time.seconds()));
  const running = patient.verify(unknown);
  const pending = await server.next();
  assert.equal(reason(await patient.verify(unknown)), "keys_unavailable");
  await pending.respond([keyA]);
  assert.equal(reason(await running), "unknown_key");
  assert.equal(server.fetches(), 5);
});

test("importJwks: too many keys, a duplicated kid or no usable key reject the set; private and oversized keys are skipped", async () => {
  assert.deepEqual([...((await importJwks({ keys: [keyA.jwk, keyB.jwk] })) ?? new Map()).keys()], [keyA.kid, keyB.kid]);
  assert.equal(await importJwks({ keys: Array.from({ length: maxJwksKeys + 1 }, () => ({ kty: "oct" })) }), undefined);
  assert.equal(
    (await importJwks({ keys: [...Array.from({ length: maxJwksKeys - 1 }, () => ({ kty: "oct" })), keyA.jwk] }))?.size,
    1,
  );
  assert.equal(await importJwks({ keys: [keyA.jwk, { ...keyB.jwk, kid: keyA.kid }] }), undefined);
  assert.equal(await importJwks({ keys: [{ ...keyA.jwk, d: "private" }] }), undefined);
  const modulus = (bytes: number) =>
    btoa(String.fromCharCode(...new Uint8Array(bytes).fill(0xff)))
      .replaceAll("+", "-")
      .replaceAll("/", "_")
      .replaceAll("=", "");
  assert.equal(await importJwks({ keys: [{ ...keyA.jwk, n: modulus(513) }] }), undefined);
  assert.equal((await importJwks({ keys: [{ ...keyA.jwk, n: modulus(513) }, keyB.jwk] }))?.size, 1);
  assert.equal(await importJwks({ keys: [] }), undefined);
  assert.equal(await importJwks("keys"), undefined);
});
