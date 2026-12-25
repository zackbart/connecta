---
type: changed
---

`connecta.read` lists a remote MCP connector's resource templates only when no advertised resource matches the URI exactly, so an exact read whose listings are not cached sends at least one downstream request less. Such a read also no longer fails when the server's template listing does.
