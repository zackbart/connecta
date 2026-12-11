---
type: fixed
---

When Clerk's Backend API rate-limits an Organization membership lookup, `clerkAuth` waits out the `Retry-After` on two clocks, the wall clock and the monotonic one, and asks again as soon as either says the wait is over. A step of the wall clock in either direction cannot stretch the wait past the `Retry-After` Clerk sent.
