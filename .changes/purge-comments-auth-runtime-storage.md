---
type: changed
---

Code comments are removed from most of `src/auth/`, `src/runtime/`, `src/storage/` and `src/executors/`. Each rule they stated is now pinned by a test that fails when the guarded line changes, and each vendor fact is carried by a test title or an `// Upstream:` link.
