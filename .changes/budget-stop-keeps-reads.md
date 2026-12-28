---
type: changed
---

A program that passes its host-call budget still returns nothing and cannot catch the stop, but its completed reads are now retained for 15 minutes under a `resultId` in `calls`, with a note on fetching them, as after any other failure. Reads kept from failed programs now use at most half of the result stash (`results.maxStashEntries` and `results.maxStashBytes`), so they no longer crowd out oversized results.
