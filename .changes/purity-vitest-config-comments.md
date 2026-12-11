---
type: changed
---

Test and configuration rules that comments in `test/purity.node.test.ts` and `vitest.config.ts` stated are now held by tests: the purity walk follows value imports and never type-only ones or module text inside strings, every import form of a `node:` builtin is refused from the root, D1 and GitHub skill entries, the Workers project runs exactly the suites that reach a Workers binding or bundle plus each one named with a reason, its fixture Workers are bundled once per run with esbuild's asynchronous build, and its compatibility dates and flags match the Worker example where the configuration says they do. The D1 SQL suite now fails in workerd when its D1 binding is missing instead of skipping. Both files no longer carry comments.
