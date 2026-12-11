import type { KVStorage, Logger } from "../../src/types.js";

const REFUSED_METHODS = new Set<PropertyKey>(["get", "set", "delete", "list", "compareAndSet"]);

export function refusingStorage(base: KVStorage, marker: string): { storage: KVStorage; refuse(on: boolean): void } {
  let refusing = false;
  const failure = () => {
    const error = new Error(`${marker} message`, { cause: new Error(`${marker} cause`) });
    error.name = `${marker}Name`;
    return error;
  };
  const storage = new Proxy(base, {
    get(target, key) {
      const value = Reflect.get(target, key, target) as unknown;
      if (typeof value !== "function") return value;
      if (!REFUSED_METHODS.has(key)) return value.bind(target);
      return (...args: unknown[]) =>
        refusing ? Promise.reject(failure()) : (value as (...a: unknown[]) => Promise<unknown>).apply(target, args);
    },
  });
  return {
    storage,
    refuse(on) {
      refusing = on;
    },
  };
}

export function carries(value: unknown, text: string, seen = new Set<unknown>()): boolean {
  if (typeof value === "string") return value.includes(text);
  if (value === null || typeof value !== "object" || seen.has(value)) return false;
  seen.add(value);
  if (value instanceof Error) {
    return [value.name, value.message, value.stack, value.cause].some((part) => carries(part, text, seen));
  }
  if (value instanceof Headers) return [...value].some((entry) => carries(entry, text, seen));
  return Reflect.ownKeys(value).some(
    (key) =>
      carries(typeof key === "string" ? key : "", text, seen) ||
      carries((value as Record<PropertyKey, unknown>)[key], text, seen),
  );
}

export function recordingLogger(): { logger: Logger; lines: unknown[][] } {
  const lines: unknown[][] = [];
  const record = (...args: unknown[]) => void lines.push(args);
  return { logger: { debug: record, info: record, warn: record, error: record }, lines };
}
