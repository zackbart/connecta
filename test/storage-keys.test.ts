import { afterEach, describe, expect, it, vi } from "vitest";
import { memoryStorage } from "../src/storage/memory.js";
import * as storageKeys from "../src/storage/keys.js";
import {
  accessTokenKeys,
  catalogKeys,
  credentialKeys,
  oauthConnectKeys,
  oauthFlowKeys,
  oauthHandoffKeys,
  resultKeys,
  resultLinkKeys,
  responseCacheKeys,
  scopes,
} from "../src/storage/keys.js";
import { compareAndSetContract } from "./storage-contract.js";

it("rejects NUL in every unencoded key component, including identity scopes", () => {
  const bad = "a\0b";
  const builders = [
    () => scopes.principal(bad),
    () => scopes.subject(bad),
    () => scopes.connector(bad),
    () => resultKeys.chunk(bad, 0),
    () => resultKeys.chunk(bad, 1),
    () => resultLinkKeys.link(bad),
    () => catalogKeys.manifest(bad),
    () => catalogKeys.chunk(bad, "rev", 1),
    () => catalogKeys.chunk("svc", bad, 1),
    () => oauthHandoffKeys.handoff(bad, "hash"),
    () => oauthHandoffKeys.handoff("svc", bad),
    () => accessTokenKeys.record(bad),
    () => accessTokenKeys.lookup(bad),
    () => accessTokenKeys.agent(bad),
    () => credentialKeys.credential(bad),
    () => credentialKeys.credential("svc", bad),
    () => oauthFlowKeys.flow(bad),
    () => oauthConnectKeys.used(bad),
  ];
  for (const build of builders) {
    expect(build).toThrow(/U\+0000 \(NUL\)/);
  }
});

it("locates the same response cache entries as namespace plus entry", () => {
  for (const [id, config, generation, partition] of [
    ["crm", "config", "generation", "private"],
    ["crm:%_?'", "config::%_?'", "gen:%_?'", "owner:%_?'"],
    ["", "", "", ""],
  ] as const) {
    const prefix = responseCacheKeys.locatorPrefix(id, config);
    const expected = responseCacheKeys.entry(responseCacheKeys.namespace(id, config, generation), partition);
    expect(responseCacheKeys.locatedEntry(prefix, generation, partition)).toBe(expected);
    expect(prefix + generation + responseCacheKeys.locatorSeparator + partition).toBe(expected);
  }
});

it("gives every key family its own prefixes, disjoint from other families and from the scope namespaces", () => {
  const families = Object.values(storageKeys).flatMap((value) =>
    typeof value === "object" && value !== null && "family" in value ? [value.family] : [],
  );
  expect(families.length).toBeGreaterThan(20);
  const scopeNamespaces = ["conn:", "principal:", "results:", "subject:"];
  for (const family of families) {
    for (const prefix of family.prefixes) {
      if (family.scope === "root") {
        for (const namespace of scopeNamespaces)
          expect(prefix.startsWith(namespace), `${family.name} ${prefix}`).toBe(false);
      }
      for (const other of families) {
        if (other === family || other.scope !== family.scope) continue;
        for (const otherPrefix of other.prefixes) {
          expect(otherPrefix.startsWith(prefix), `${family.name} ${prefix} claims ${other.name} ${otherPrefix}`).toBe(
            false,
          );
        }
      }
    }
  }
});

it("builds every key inside its own family's prefixes", () => {
  const keyed = Object.values(storageKeys).flatMap((value) =>
    typeof value === "object" && value !== null && "family" in value ? [value] : [],
  );
  const insideScope = (key: string) => key.replace(/^principal:a:/, "").replace(/^(?:conn:a:|subject:a:|results:)/, "");
  for (const { family, ...builders } of keyed) {
    const owns = (key: unknown) =>
      typeof key === "string" && family.prefixes.some((prefix) => insideScope(key).startsWith(prefix));
    for (const [name, build] of Object.entries(builders)) {
      if (build === responseCacheKeys.locatorSeparator) continue;
      const emitted: unknown[] =
        typeof build === "function"
          ? [build("a", "a", "a", "a"), build(`${family.prefixes[0]}a`, "a", "a", "a")]
          : [build];
      expect(emitted.some(owns), `${family.name}.${name} built ${JSON.stringify(emitted)}`).toBe(true);
    }
  }
});

describe("memoryStorage", () => {
  compareAndSetContract(() => memoryStorage());

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("sweeps expired entries a bounded number at a time on later writes, with no background job", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.parse("2026-01-01T00:00:00.000Z") });
    const storage = memoryStorage();
    for (let i = 0; i < 40; i++) await storage.set(`expired-${String(i).padStart(2, "0")}`, "x", { ttlSeconds: 1 });
    vi.setSystemTime(Date.now() + 2_000);
    const deleted: unknown[] = [];
    const deleteEntry = Map.prototype.delete;
    vi.spyOn(Map.prototype, "delete").mockImplementation(function (this: Map<unknown, unknown>, key: unknown) {
      deleted.push(key);
      return deleteEntry.call(this, key);
    });
    for (const value of ["a", "b", "c", "d", "e"]) {
      const before = deleted.length;
      await storage.set("live", value);
      expect(deleted.length - before).toBeLessThanOrEqual(16);
    }
    expect(new Set(deleted).size).toBe(40);
  });
});
