---
type: changed
breaking: true
---

The optional `@cloudflare/codemode` peer range is now `^0.5.5`, narrowed from `^0.4.4 || ^0.5.0` to drop versions the test suite does not exercise. 0.5.5 is the first version with codemode's own handling of a host call that arrives after its run has ended, which Connecta's Workers executor now assumes is present. A Worker deployment on `@cloudflare/codemode` 0.4.4 through 0.5.4 upgrades it to 0.5.5 or later (`npm install @cloudflare/codemode@^0.5.5`) in the same change that bumps Connecta.
