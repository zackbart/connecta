---
type: fixed
---

A QuickJS run never returns a result once its guest-CPU budget or wall deadline is spent: the runtime checks both after reading the program's returned value, after copying out each part of a returned string and after each pass of pending jobs, and ends such a run with that budget's error. A returned value whose `toJSON` throws is still returned as its string form, and other values are returned unchanged.
