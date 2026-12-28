---
type: changed
---

When a tool the deployment serves as `read-repeatable` answers a program with an error, such as a query the database rejected, the result says to correct the call and run the program again instead of reporting a write of unknown outcome that must not be rerun. Connecta still sends the call once, and ordinary writes, lost answers and authorization failures keep every warning.
