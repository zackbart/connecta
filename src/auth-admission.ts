import { Duration, Effect, Exit } from "effect";
import { authCall, AuthenticationWork, authProgram, authValue, hasAuthProgram, registerAuth } from "./auth/native.js";
import { failureRecord, logFailure } from "./operator-record.js";
import { fromSignal, runEdge, withDeadlineEffect } from "./runtime/run.js";
import { Settlement } from "./runtime/settlement.js";
import type { AuthResult, InboundAuth, InboundAuthRuntimeContext, Logger } from "./types.js";

const AUTHENTICATION_CONCURRENCY = 16;
const QUEUE_LIMIT = 16;
const QUEUE_WAIT_MS = 2_000;
const ABANDONED_ALLOWANCE = 16;
const SETTLEMENT_GRACE_MS = 1_000;
const CLERK_DEADLINE_MS = 10_000;
const NATIVE_DEADLINE_MS = 5_000;
let active = 0;
let abandoned = 0;
let unreachable = 0;
type Charge = { state: "active" | "abandoned" | "released" };
const overdue = new Set<Charge>();
type Refusal = "authentication_busy" | "authentication_abandoned_saturated";
const queue: Settlement<Refusal | undefined>[] = [];

const collector =
  typeof FinalizationRegistry === "function"
    ? new FinalizationRegistry<Charge>((charge) => {
        if (release(charge)) unreachable++;
      })
    : undefined;

/** Health counters: plain numbers and one runtime fact, no request facts. */
export function authenticationSnapshot() {
  return {
    active,
    limit: AUTHENTICATION_CONCURRENCY,
    queued: queue.length,
    queueLimit: QUEUE_LIMIT,
    abandoned,
    abandonedLimit: ABANDONED_ALLOWANCE,
    abandonedSaturated: abandoned >= ABANDONED_ALLOWANCE,
    unreachableRelease: collector !== undefined,
  };
}

function abandon(charge: Charge): void {
  if (charge.state !== "active") return;
  if (abandoned >= ABANDONED_ALLOWANCE) {
    overdue.add(charge);
    return;
  }
  charge.state = "abandoned";
  active--;
  abandoned++;
}

function release(charge: Charge): boolean {
  if (charge.state === "released") return false;
  overdue.delete(charge);
  if (charge.state === "active") active--;
  else abandoned--;
  charge.state = "released";
  for (const waiting of overdue) {
    if (abandoned >= ABANDONED_ALLOWANCE) break;
    overdue.delete(waiting);
    abandon(waiting);
  }
  pump();
  return true;
}

function pump(): void {
  while (queue.length > 0) {
    if (abandoned >= ABANDONED_ALLOWANCE) {
      queue.shift()!.settle(Exit.succeed("authentication_abandoned_saturated"));
      continue;
    }
    if (active >= AUTHENTICATION_CONCURRENCY) return;
    active++;
    queue.shift()!.settle(Exit.succeed(undefined));
  }
}

function leave(ticket: Settlement<Refusal | undefined>): boolean {
  const index = queue.indexOf(ticket);
  if (index < 0) return false;
  queue.splice(index, 1);
  return true;
}

function returnGrant(ticket: Settlement<Refusal | undefined>): void {
  const outcome = ticket.outcome;
  if (outcome && Exit.isSuccess(outcome) && outcome.value === undefined) {
    active--;
    pump();
  }
}

function queued<A>(
  signal: AbortSignal,
  admitted: () => Effect.Effect<A, unknown>,
  refused: (reason: Refusal) => Effect.Effect<A, unknown>,
): Effect.Effect<A, unknown> {
  const ticket = new Settlement<Refusal | undefined>();
  queue.push(ticket);
  const giveUp = (outcome: Effect.Effect<Refusal | undefined, unknown>) =>
    Effect.suspend(() => (leave(ticket) ? outcome : ticket.wait()));
  let heard = false;
  return Effect.raceAllFirst([
    ticket.wait(),
    Effect.sleep(Duration.millis(QUEUE_WAIT_MS)).pipe(
      Effect.andThen(giveUp(Effect.succeed<Refusal>("authentication_busy"))),
    ),
    fromSignal(signal).pipe(Effect.catch((reason) => giveUp(Effect.fail(reason)))),
  ]).pipe(
    Effect.flatMap((refusal) =>
      Effect.suspend(() => {
        heard = true;
        if (refusal !== undefined) return refused(refusal);
        if (!signal.aborted) return admitted();
        returnGrant(ticket);
        return Effect.fail(signal.reason);
      }),
    ),
    Effect.onInterrupt(() =>
      Effect.sync(() => {
        if (!heard && !leave(ticket)) returnGrant(ticket);
      }),
    ),
  );
}

type Lifetime = { track(pending: Promise<unknown>): void; deadline(ms: number): void };
const lifetimes = new WeakMap<Request, { deref(): Lifetime | undefined }>();
const weakly = (lifetime: Lifetime) =>
  typeof WeakRef === "function" ? new WeakRef(lifetime) : { deref: () => lifetime };

/**
 * Race the caller and a five-second deadline for a native operation that
 * cannot be cancelled. The caller gets a prompt answer; the operation itself
 * stays charged to this invocation until it actually settles.
 */
export function withAuthenticationDeadline<T>(
  request: Request,
  operation: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  return runEdge(authProgram<T>(withAuthenticationDeadlineNative, [request, operation]));
}
const withAuthenticationDeadlineNative = /* @__PURE__ */ registerAuth(withAuthenticationDeadline, function <
  T,
>(request: Request, operation: (signal: AbortSignal) => Promise<T>) {
  return Effect.suspend(() => {
    const lifetime = lifetimes.get(request)?.deref();
    lifetime?.deadline(NATIVE_DEADLINE_MS);
    const bounded = withDeadlineEffect(
      (signal) => {
        signal.throwIfAborted();
        return authCall<T>(operation, [signal]);
      },
      { timeoutMs: NATIVE_DEADLINE_MS, signal: request.signal, timeoutError: new Error("Authentication timed out") },
    );
    return lifetime ? bounded.pipe(Effect.provideService(AuthenticationWork, lifetime)) : bounded;
  });
});

function authenticationBusyResponse(logger: Logger, reason: Refusal): Response {
  logFailure(logger, "Authentication admission refused", failureRecord({ reason }));
  return Response.json(
    { error: { code: "authentication_busy", message: "Authentication capacity reached.", retryable: true } },
    { status: 503, headers: { "Cache-Control": "no-store", "Retry-After": "1" } },
  );
}

/** The sole route boundary for invoking an inbound adapter, including its SDK. */
export function authenticate(
  provider: InboundAuth,
  request: Request,
  baseUrl: string,
  runtimeContext: InboundAuthRuntimeContext | undefined,
  logger: Logger,
  settle?: (pending: Promise<unknown>) => void,
): Promise<
  | {
      admitted: true;
      result: AuthResult;
    }
  | {
      admitted: false;
      response: Response;
    }
> {
  return runEdge(
    authProgram<
      | {
          admitted: true;
          result: AuthResult;
        }
      | {
          admitted: false;
          response: Response;
        }
    >(authenticateNative, [provider, request, baseUrl, runtimeContext, logger, settle]),
  );
}
const authenticateNative = /* @__PURE__ */ registerAuth(
  authenticate,
  function (
    provider: InboundAuth,
    request: Request,
    baseUrl: string,
    runtimeContext: InboundAuthRuntimeContext | undefined,
    logger: Logger,
    settle?: (pending: Promise<unknown>) => void,
  ) {
    return Effect.suspend<Awaited<ReturnType<typeof authenticate>>, unknown, never>(() => {
      request.signal.throwIfAborted();
      if (unreachable > 0) {
        unreachable = 0;
        logFailure(
          logger,
          "Authentication released after its pending work became unreachable",
          failureRecord({ reason: "authentication_unreachable" }),
        );
      }
      const refused = (reason: Refusal) =>
        Effect.sync(() => ({ admitted: false as const, response: authenticationBusyResponse(logger, reason) }));
      if (abandoned >= ABANDONED_ALLOWANCE) return refused("authentication_abandoned_saturated");
      if (active < AUTHENTICATION_CONCURRENCY && queue.length === 0) {
        active++;
        return admitted();
      }
      if (queue.length >= QUEUE_LIMIT) return refused("authentication_busy");
      return queued(request.signal, admitted, refused);
    });

    function admitted(): Effect.Effect<Awaited<ReturnType<typeof authenticate>>, unknown> {
      const charge: Charge = { state: "active" };
      const token = {};
      collector?.register(token, charge, token);
      let remaining = 1;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let complete!: () => void;
      const done = new Promise<void>((resolve: (value: void | PromiseLike<void>) => void) => {
        complete = resolve;
      });
      const finish = () => {
        if (--remaining !== 0) return;
        clearTimeout(timer);
        collector?.unregister(token);
        if (lifetimes.get(request)?.deref() === lifetime) lifetimes.delete(request);
        release(charge);
        complete();
      };
      const lifetime: Lifetime = {
        deadline(ms) {
          clearTimeout(timer);
          timer = setTimeout(() => {
            abandon(charge);
            pump();
          }, ms + SETTLEMENT_GRACE_MS);
        },
        track(pending) {
          remaining++;
          void pending.then(finish, finish);
        },
      };
      lifetime.deadline(CLERK_DEADLINE_MS);
      lifetimes.set(request, weakly(lifetime));
      if (hasAuthProgram(provider.authorize)) {
        settle?.(done);
        return authCall<AuthResult>(provider.authorize, [request, baseUrl, runtimeContext], provider).pipe(
          Effect.provideService(AuthenticationWork, lifetime),
          Effect.ensuring(Effect.sync(finish)),
          Effect.map((result) => ({ admitted: true as const, result })),
        );
      }
      let asynchronous = false;
      try {
        const result = provider.authorize(request, baseUrl, runtimeContext);
        if ("ok" in result) return Effect.succeed({ admitted: true as const, result });
        asynchronous = true;
        const pending = result.finally(finish);
        settle?.(done);
        return authValue<AuthResult>(() => pending).pipe(Effect.map((result) => ({ admitted: true as const, result })));
      } finally {
        if (!asynchronous) finish();
      }
    }
  },
);
