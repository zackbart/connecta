---
type: changed
---

`pnpm run check` builds the operator UI at most once and skips the build when its inputs are unchanged, `pnpm run build` no longer regenerates provider lists that `check:static` already verifies, Vitest builds the operator UI itself so a clean checkout can run `pnpm exec vitest run <file>`, catalog cache cases that do not depend on D1 run once on Node, and the guest API contract suites are split so they run in parallel.
