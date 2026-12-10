---
type: changed
---

Contributor checks now enforce rules that were only stated: the `// Node-only:` header on Node suites, no `*.node.test.ts` in `WORKERS_SUITES`, the `CLAUDE.md` symlink, no bare `tsc` in scripts, one shared `@effect/ui` commit, matching connecta-eve and core versions, and fresh generated version files in `check:static`. `check:fast` now fetches `origin/main` itself and warns when offline.
