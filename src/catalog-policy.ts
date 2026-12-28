import { Context } from "effect";
import type { CompletedCatalogRefresh } from "./catalog-cache.js";
import { callerOf } from "./connector-caller.js";
import { serviceFor } from "./runtime/call.js";
import type { ConnectorContext, KVStorage } from "./types.js";

export interface CatalogCacheSettings {
  storage: KVStorage;
  partition: string;
  credentialRevision?: () => number;
  sharedPartition?: string;
  defaultTtlMs: number;
  minTtlMs: number;
  zeroTtlMs?: number;
  maxTtlMs: number;
  onCompletedCatalogRefresh?: (refresh: CompletedCatalogRefresh, ctx: ConnectorContext) => void | Promise<void>;
}

export class CatalogPolicy extends Context.Service<CatalogPolicy, CatalogCacheSettings>()(
  "connecta/operation/CatalogPolicy",
) {}

export class LiveCatalogListing extends Context.Service<LiveCatalogListing, true>()(
  "connecta/operation/LiveCatalogListing",
) {}

/** Set on a read that only ranks, so it may take a catalog's search record in place of its schemas. */
export class SearchRecordRead extends Context.Service<SearchRecordRead, true>()(
  "connecta/operation/SearchRecordRead",
) {}

export function readsSearchRecord(ctx: ConnectorContext): boolean {
  return serviceFor(ctx, SearchRecordRead) === true;
}

export function listsCatalogLive(ctx: ConnectorContext): boolean {
  return serviceFor(ctx, LiveCatalogListing) === true;
}

/** The store and owner partition this connector's catalog cache uses, for bounded facts kept beside it. */
export function catalogOwnerPartition(ctx: ConnectorContext): { storage: KVStorage; partition: string } {
  const policy = serviceFor(ctx, CatalogPolicy);
  return {
    storage: policy?.storage ?? ctx.storage,
    partition: JSON.stringify([policy?.partition ?? JSON.stringify(callerOf(ctx) ?? null), ctx.baseUrl, ctx.publicUrl]),
  };
}
