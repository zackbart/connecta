---
type: changed
breaking: true
---

`rotate`, `revoke` and `adopt` on an agent token manager throw `ConfigError`, a `TypeError`, before any storage call when the `deadline` option is present but not a number, or is `NaN`. A numeric string or a `Date` is refused rather than coerced, and `NaN` no longer lets the operation write before reporting `outcome_unknown`. Pass epoch milliseconds as a number, such as `date.getTime()`, or omit `deadline`.
