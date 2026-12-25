---
type: changed
---

A catalog is parsed, checked and copied once per isolate instead of on every request, for remote MCP and `api()` connectors. With a 200-tool connector and no stored credential, a search or a tool call uses about 40% of the CPU it did. With a stored credential the saving is 10 to 20%, because each request still scans the catalog for it. Credential redaction, classification and storage checks still run for each request.
