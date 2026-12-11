---
type: fixed
---

Registry warnings that name a configured or downstream tool (a dormant classification override, a classification override the connector's write declaration outranks, an unreachable pool grant, and a static tool missing its description or `inputSchema`) quote the `connector.tool` address as a JSON string in which no control character (C0, DEL and C1), Unicode format character (such as the soft hyphen, zero-width space, bidirectional embedding, override and isolate controls, the byte order mark and tag characters) or line or paragraph separator (U+2028, U+2029) appears raw: each is written as JSON's `\b`, `\t`, `\n`, `\f` or `\r` where it has one, and otherwise as a lowercase `\uXXXX` escape for each UTF-16 unit. Apart from JSON's escaping of `"` and `\`, every other character of the name is unchanged. A pool grant whose tool name holds a control character is reported without its name.
