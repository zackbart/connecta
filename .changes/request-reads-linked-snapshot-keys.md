---
type: fixed
---

A request remembers a key that a catalog snapshot returns, whether it asked for that key or the snapshot located it from the generation, only when no write to that key in the same process or isolate was observed after the snapshot began. Any such key that was set or deleted while the snapshot was in flight is read from storage again the next time the request needs it, and keys no write touched are still answered from the request's memo.
