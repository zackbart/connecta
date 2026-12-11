---
type: changed
---

The `connecta/no-comments` lint rule and `scripts/strip-comments.mjs` now keep every JSDoc block the declaration emit publishes: on local declarations an export's type names, union, intersection and tuple members, parameters of public class methods and constructors, parameters of exported arrow and function constants, and properties of object literals whose inferred type an export publishes (through `typeof`, a spread, a local function's return, or a generic parameter that returns its argument's type). JSDoc on `#private` members, on parameters of private methods and on overload implementations, which the emit drops, is no longer kept. `src/config.ts`, `src/config-schema.ts`, `src/credential-contract.ts`, `src/errors.ts` and `src/operator-ui/model.ts` no longer hold comments outside published JSDoc.
