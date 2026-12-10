---
type: changed
---

Code comments are now banned by the `connecta/no-comments` lint rule in `packages/` and `scripts/`, except compiler and linter directives, bundler annotations, Node-only suite headers, `// Upstream:` links for vendor-forced behavior, and JSDoc on published API; `scripts/strip-comments.mjs` removes the rest area by area, and `prune-declarations.mjs --report-jsdoc` lists JSDoc on unpublished declarations.
