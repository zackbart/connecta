---
type: fixed
---

On Node, a cached Clerk `gate` or `allowedDomains` verdict no longer outlives a backward step of the wall clock. The cache checked only that the clock had not reached the verdict's expiry, so after a step back an admitted user could stay admitted, without `gate` being asked, for up to the size of the step. The Organization membership cache had a similar gap: it could serve an answer the clock had stepped back over, and it could cache an answer whose lookup saw the clock step back.

Both caches now time each answer from its lookup's start on both the wall clock and `performance.now()`. An answer is cached only if both clocks are still inside its lifetime when the lookup ends, and is served only while both are and read finite numbers. On Node, `performance.now()` is monotonic, so while the host is awake a cached answer is never served more than its lifetime after its lookup began, whatever the wall clock does: 60 seconds for an admission, 30 for a refusal. A suspend pauses that clock, and the wall clock ends the answer instead unless it also steps back across the suspend. On Cloudflare Workers, `performance.now()` follows the wall clock, so a backward step of the platform clock can still extend a cached answer by up to the size of the step.

Two more changes to the `gate` cache. A newer verdict for a user is no longer replaced by an older lookup that finishes later; the membership cache already worked this way. And `gate` now admits only when it returns or resolves to `true`. A `gate` that returned another truthy value, such as the string `"no"`, used to admit the user; it now refuses them.

Cached activity labels, which grant nothing, are checked against the same two clocks. They still last 5 minutes from when they are stored, or 30 seconds when no label was found.
