---
type: fixed
---

When Clerk's Backend API rate-limits an Organization membership lookup, `clerkAuth` times the `Retry-After` on both the wall clock and `performance.now()`, and asks again as soon as either says the wait is over. On Node, while the host is awake, a step of the wall clock cannot stretch the wait past the `Retry-After` Clerk sent.
