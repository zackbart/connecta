---
type: changed
---

A page of a stored result reads its chunks together from the built-in D1 and SQLite stores: usually in one storage round trip, never more than two. Reading a 600 KB result to its end in 24,000 byte pages takes 26 round trips instead of 61.
