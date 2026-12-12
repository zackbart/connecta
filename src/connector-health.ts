import { Effect } from "effect";
import { catalogOwnerPartition } from "./catalog-policy.js";
import { canonicalJson } from "./canonical-json.js";
import type { RegistryView } from "./registry.js";
import { secretDigest } from "./storage-digest.js";
import { responseCacheKeys, type StorageKey } from "./storage/keys.js";
import type { Connector, KVStorage, Logger } from "./types.js";
import { CONNECTA_VERSION } from "./version.js";

const configs = new WeakMap<Connector, string>();
function describedConfig(connector: Connector): string {
  let config = configs.get(connector);
  if (config === undefined) {
    let described: unknown = null;
    try {
      described = connector.describe?.() ?? null;
    } catch {
      described = null;
    }
    config = canonicalJson([CONNECTA_VERSION, connector.kind ?? null, connector.authScope ?? null, described]);
    configs.set(connector, config);
  }
  return config;
}

const endpoints = new WeakMap<object, string>();
/** Bind the admitted endpoint to a request scope, before any discovery runs in it. */
export function bindDiscoveryEndpoint(requestScope: object, endpoint: string): void {
  endpoints.set(requestScope, endpoint);
}

export interface HealthAddress {
  storage: KVStorage;
  digest: string;
  generationKey: StorageKey;
  logger: Logger;
}

/** Where one connector's records sit in this view's owner partition. */
export function healthAddress(
  registry: RegistryView,
  id: string,
  baseUrl: string,
  requestScope: object,
): Effect.Effect<HealthAddress | undefined> {
  return Effect.suspend(() => {
    const connector = registry.getConnector(id);
    if (!connector) return Effect.succeed(undefined);
    const ctx = registry.contextFor(id, baseUrl, requestScope);
    const { storage, partition } = catalogOwnerPartition(ctx);
    if (!storage) return Effect.succeed(undefined);
    return Effect.promise(async () => ({
      storage,
      digest: await secretDigest(
        ctx,
        JSON.stringify([partition, endpoints.get(requestScope) ?? null, describedConfig(connector)]),
      ),
      generationKey: responseCacheKeys.generation(id),
      logger: ctx.logger,
    }));
  }).pipe(Effect.catchCause(() => Effect.succeed(undefined)));
}
