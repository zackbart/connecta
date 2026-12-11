---
type: added
---

`ConfigError` is exported from `@zackbart/connecta`. It is the one class every entry point throws for invalid configuration or options, including `createConnecta`, `deadboltSource`, `sqliteActivityStore`, `githubSkills` and the agent token manager, so `error instanceof ConfigError` holds for all of them. It extends `TypeError`.
