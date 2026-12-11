---
type: fixed
---

A request remembers a key that a catalog snapshot returns, whether it asked for that key or the snapshot located it from the generation, only when no write to that key through the same storage, or a view of it, was observed after the snapshot began. Such a key set or deleted through that storage while the snapshot was in flight is read from storage again the next time the request needs it, and keys no write touched are still answered from the request's memo. Writes from another isolate or process, or through another storage instance, are not observed. When a request forgets a key prefix, that also covers reads of those keys still in flight: their values are not remembered.
