---
type: fixed
---

A search that reads a remote MCP connector's cached catalog before listing it now hands the session's closing `DELETE` to the runtime's `waitUntil`. Before, a Worker could end the invocation first and leave the downstream session open until its own timeout.
