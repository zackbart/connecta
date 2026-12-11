---
type: fixed
---

`@zackbart/connecta/deadbolt` maps the `workerd`, `worker` and `browser` conditions to `null`, so a TypeScript project resolving with any of them as `customConditions` reports the import as unresolvable, and a bundler using them refuses it. Node resolution (`node16`, `nodenext`, and `bundler` without those conditions) still gets its types.
