import type { Effect } from "effect";

export function* upwardStep<A, E, R>(effect: Effect.Effect<A, E, R>): Generator<Effect.Effect<A, E, R>, A, any> {
  return yield effect;
}
