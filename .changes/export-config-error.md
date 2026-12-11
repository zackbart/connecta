---
type: added
---

`ConfigError` is exported from `@zackbart/connecta`. `createConnecta`, `deadboltSource`, `sqliteActivityStore`, `githubSkills` and the agent token manager throw it for invalid configuration or options, so `error instanceof ConfigError` holds for those errors whichever entry point they come from. It extends `TypeError`.
