import { SecretSourceError, type SecretSource, type SecretSourceFailure } from "../../src/secret-source.js";

export type FakeEntry = string | SecretSourceFailure | { hang: true } | { throws: Error };

export interface FakeSecretSource extends SecretSource {
  readonly calls: string[];
  entries: Record<string, FakeEntry>;
}

const FAILURES = new Set<string>(["refused", "not_found", "locked", "unreachable"]);
const REFERENCE = /^fake:\/\/([A-Za-z0-9_-]+)\/[^\s]+$/;

/**
 * An in-memory store with the `fake://<vault>/<item>` syntax. Every entry a
 * test names is either a value, a typed failure, a hang until abort, or an
 * arbitrary throw; anything else is not found.
 */
export function fakeSecretSource(
  options: {
    id?: string;
    title?: string;
    allow?: readonly string[];
    entries?: Record<string, FakeEntry>;
    timeoutMs?: number;
  } = {},
): FakeSecretSource {
  const calls: string[] = [];
  const source: FakeSecretSource = {
    id: options.id ?? "fake",
    title: options.title ?? "Fake store",
    scheme: "fake",
    allow: options.allow ?? ["team"],
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    calls,
    entries: { ...options.entries },
    check(reference) {
      const match = REFERENCE.exec(reference);
      return match ? { ok: true, vault: match[1]! } : { ok: false, reason: "expected fake://<vault>/<item>" };
    },
    resolve(reference, { signal }) {
      calls.push(reference);
      return new Promise<string>((resolve, reject) => {
        const aborted = () => reject(new SecretSourceError("unreachable", `aborted while reading ${reference}`));
        if (signal.aborted) return aborted();
        signal.addEventListener("abort", aborted, { once: true });
        queueMicrotask(() => {
          const entry = source.entries[reference];
          if (entry !== undefined && typeof entry === "object" && "hang" in entry) return;
          signal.removeEventListener("abort", aborted);
          if (entry === undefined) reject(new SecretSourceError("not_found", `no entry at ${reference}`));
          else if (typeof entry === "object") reject(entry.throws);
          else if (FAILURES.has(entry)) {
            reject(new SecretSourceError(entry as SecretSourceFailure, `store said ${entry} for ${reference}`));
          } else resolve(entry);
        });
      });
    },
  };
  return source;
}
