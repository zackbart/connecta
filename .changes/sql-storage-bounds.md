---
type: fixed
---

`sqliteStorage` and `d1Storage` list a prefix by searching the key index from the prefix up to a key above every key that starts with it, in any SQLite text encoding, and return the same keys in the same order. Their `getMany` uses one statement text per batch size, at most 64, and the SQLite driver keeps at most 256 prepared statements, dropping the least recently used and finalizing it where Node offers `StatementSync.close()`. The `list` of `sqliteActivityStore` and `d1ActivityStore` returns 1 to 100 rows for a finite `limit`, truncated toward zero, and 50 rows for a `limit` that is not a finite number, as the activity route does.
