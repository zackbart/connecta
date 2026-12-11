---
type: changed
breaking: true
---

`clerkAuth`'s `gate` admits a user only when it returns or resolves to exactly `true`; any other value, including a truthy one such as `1`, `"yes"` or an object, refuses them. A `gate` that signals admission with a truthy non-boolean must return `true`, for example `Boolean(member)`.
