---
type: fixed
---

Output redaction returns only what it read and matched. A copy of a caller's object or array holds the fields, keys, length and prototype the walk read, never a second read, and once a `toJSON` or an error's getter runs during the walk, every container read before it is returned as such a copy. A number literal in JSON inside a string that does not read back as the number it parses to is checked as written. A tiny or short private value is matched under every layer of JSON escapes up to eight, however wide each layer's escapes, and text still escaped past eight layers is withheld. When leaves are checked one by one, the seam between them is checked as deep as the widest form matched whole.
