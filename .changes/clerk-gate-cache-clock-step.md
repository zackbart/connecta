---
type: fixed
---

A cached Clerk `gate` or `allowedDomains` verdict no longer outlives a backward step of the deployment's clock. The cache checked only that the clock had not yet reached an entry's expiry, so after a step back an admitted user kept being admitted, without `gate` being asked, for as long as the step. A verdict is now served only while the clock reads between its lookup's start and 60 seconds later (30 for a refusal), and a clock that reads no number serves none; outside that window the next request asks again. The window now starts when the lookup starts rather than when it finishes, as the Organization membership cache already did. Cached activity labels follow the same window. A step back that stays inside the window can still extend a verdict by the size of the step.
