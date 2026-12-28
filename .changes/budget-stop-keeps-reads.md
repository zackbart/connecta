---
type: changed
---

A program that passes its host-call budget still returns nothing and cannot catch the stop, but each read it completed is now retained for 15 minutes under a `resultId` in `calls`, and the error says to fetch those instead of repeating them.
