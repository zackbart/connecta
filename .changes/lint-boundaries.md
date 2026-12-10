---
type: changed
---

Oxlint now owns the source boundaries: no package self-imports, test or platform Effect packages, Effect area modules outside their seams, fiber starters outside the edge runners, `Effect.log*`, `process.env`, `console` or Node builtins in `src/`, Node builtins only in `*.node.test.ts` suites, and no Effect in `@zackbart/edge-auth`.
