import type { ConnectorContext } from "../types.js";

type Observation = (context: ConnectorContext) => Promise<boolean>;
const observations = new WeakMap<object, Observation>();

export function withStoredAuth<T extends object>(target: T, observe: Observation): T {
  observations.set(target, observe);
  return target;
}

export function storedAuthObservation(target: object): Observation | undefined {
  return observations.get(target);
}
