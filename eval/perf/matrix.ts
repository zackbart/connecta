export interface Cell {
  id: string;
  catalogZeroTtlSeconds: 0 | 300;
  connectors: 1 | 6 | 24;
  largestCatalog: 8 | 400;
  resultBytes: 1_024 | 65_536 | 614_400;
  secrets: boolean;
  why: string;
}

const base = {
  catalogZeroTtlSeconds: 300,
  connectors: 6,
  largestCatalog: 8,
  resultBytes: 1_024,
  secrets: false,
} as const;

export const CELLS: Cell[] = [
  { id: "base", ...base, why: "the shipped shapes' reuse, six small connectors, 1 KB reads, no secrets" },
  { id: "zero-ttl", ...base, catalogZeroTtlSeconds: 0, why: "the library default: every request relists" },
  { id: "connectors-1", ...base, connectors: 1, why: "connector count, reused" },
  { id: "connectors-1-zero-ttl", ...base, connectors: 1, catalogZeroTtlSeconds: 0, why: "connector count, relisted" },
  { id: "connectors-24", ...base, connectors: 24, why: "connector count past the discovery concurrency of 4" },
  {
    id: "connectors-24-zero-ttl",
    ...base,
    connectors: 24,
    catalogZeroTtlSeconds: 0,
    why: "the relisting cost scales with connectors",
  },
  {
    id: "tools-400",
    ...base,
    largestCatalog: 400,
    why: "catalog size: one 400-tool connector, chunked catalog storage and indexing",
  },
  {
    id: "tools-400-zero-ttl",
    ...base,
    largestCatalog: 400,
    catalogZeroTtlSeconds: 0,
    why: "the relisting cost scales with catalog size",
  },
  { id: "result-64k", ...base, resultBytes: 65_536, why: "result size: past the inline result cap" },
  { id: "result-600k", ...base, resultBytes: 614_400, why: "result size: a retained result in many chunks" },
  { id: "secrets", ...base, secrets: true, why: "vault reads and sent-secret redaction" },
  {
    id: "secrets-result-600k",
    ...base,
    secrets: true,
    resultBytes: 614_400,
    why: "redaction over a large result",
  },
];

export const OPERATIONS = ["tools/list", "search_tools", "call_tool", "execute_code"] as const;
export type Operation = (typeof OPERATIONS)[number];

export interface Counts {
  storageRoundTrips: number;
  storageStatements: number;
  tracedRoundTrips: number;
  downstreamRequests: number;
  downstreamListings: number;
  catalogLookups: number;
  catalogHits: number;
  catalogStores: number;
  responseBytes: number;
}

export const COUNTERS = [
  "storageRoundTrips",
  "storageStatements",
  "tracedRoundTrips",
  "downstreamRequests",
  "downstreamListings",
  "catalogLookups",
  "catalogHits",
  "catalogStores",
  "responseBytes",
] as const satisfies readonly (keyof Counts)[];

export const PHASES = ["first", "warm"] as const;

interface OperationCounts {
  first: Counts;
  warm: Counts;
}

export type CellCounts = Record<Operation, OperationCounts>;

export interface CellLatency {
  operation: Operation;
  firstMs: number;
  samples: number;
  p50Ms: number;
  p90Ms: number;
  minMs: number;
  maxMs: number;
}

export interface CellResult {
  counts: CellCounts;
  latency: CellLatency[];
}
