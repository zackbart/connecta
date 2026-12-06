---
type: added
---

Skill sources take an optional `index: [{ name, when }]`, and the endpoint instructions end with the index of every source the caller sees, telling the agent to read a matching skill with the `skills` tool before that work, within 1,024 bytes. Only a configured index renders; `inlineSkills` refuses an index name that is not one of its skills. The `skills` tool carries `anthropic/alwaysLoad` while the caller sees a source.
