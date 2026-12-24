---
type: changed
---

A catalog is parsed, checked and copied once per isolate instead of on every request, for remote MCP and `api()` connectors. With a 200-tool connector, a tool call uses about a third of the CPU it did and a search about a quarter. Credential redaction, classification and storage checks still run for each request.
