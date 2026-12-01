---
type: security
---

Development tooling only, with no change to the published package or its dependencies: the lockfile moves `wrangler` to 4.153.0 and `@cloudflare/vitest-plugin` to 1.4.8 within their declared ranges, resolving patched Undici 7.30.1 and Zod 4.6.6 for Miniflare and the Vitest plugin, and a scoped `miniflare>ws` override resolves `ws` 8.23.1. CI now reports the full development graph audit as a non-blocking warning.
