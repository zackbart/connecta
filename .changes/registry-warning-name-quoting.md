---
type: fixed
---

Registry warnings that name a configured or downstream tool (a dormant classification override, a classification override the connector's write declaration outranks, an unreachable pool grant, and a static tool missing its description or `inputSchema`) quote the `connector.tool` address as a JSON string in which every control character (C0, DEL and C1), every Unicode format character (such as the soft hyphen, zero-width space, bidirectional embedding, override and isolate controls, the byte order mark and tag characters) and the line and paragraph separators U+2028 and U+2029 appear as `\uXXXX` escapes; every other character of the name is unchanged. A pool grant whose tool name holds a control character is reported without its name.
