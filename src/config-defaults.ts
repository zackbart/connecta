export const CONFIG_DEFAULTS = {
  authElicitation: true,
  discovery: {
    concurrency: 4,
    catalogTtlSeconds: 300,
    catalogMinTtlSeconds: 0,
    catalogZeroTtlSeconds: 0,
    catalogMaxTtlSeconds: 86_400,
    probeTimeoutMs: 30_000,
  },
  calls: {
    maxResultBytes: 24_000,
  },
  results: {
    maxStashBytes: 8 * 1024 * 1024,
    maxStashEntries: 64,
    downloads: false,
  },
  execute: {
    maxEmittedBytes: 4_000_000,
    maxEmittedBlocks: 32,
    maxHostCalls: 20,
    hostCallTimeoutMs: 15_000,
    watchdogMs: 55_000,
    maxWrites: 10,
    maxResultChars: 24_000,
    readRoute: true,
  },
  admission: {
    requests: {
      concurrency: 16,
      maxQueueSize: 32,
      queueTimeoutMs: 5_000,
      retryAfterMs: 1_000,
      maxDurationMs: 300_000,
      maxBodyBytes: 4 * 1024 * 1024,
    },
    code: {
      concurrency: 2,
      maxQueueSize: 8,
      queueTimeoutMs: 5_000,
      retryAfterMs: 1_000,
    },
  },
} as const;
