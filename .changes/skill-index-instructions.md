---
type: added
---

Skill sources take an optional `index: [{ name, when }]`, and the endpoint instructions end with the index of every source the caller sees, telling the agent to read a matching skill with the `skills` tool before that work, within 1,024 bytes. `inlineSkills` derives its index from each skill's description unless one is given; `githubSkills` logs an operator warning when a loaded snapshot lacks a skill its index names. The `skills` tool carries `anthropic/alwaysLoad` while the caller sees a source, and native skill listings put source skills right after `usage`, before connector guides.
