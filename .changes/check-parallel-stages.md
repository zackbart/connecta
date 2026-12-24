---
type: changed
---

`pnpm run check` and `check:static` run independent stages together within the machine's cores, report every static failure in one run, and stop the tests and build when one fails. `CHECK_CORES` sets a lower limit.
