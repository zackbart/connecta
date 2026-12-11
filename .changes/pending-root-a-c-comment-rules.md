---
type: changed
---

Agent configuration and identity, agent admission observations, call classification and recovery, configuration defaults and their provenance, connector access grants, connector scope cleanup, connector health keys and stored operator status keep their rules in names, types and tests instead of comments, and are off the comment policy's pending list. Config provenance no longer filters a connector's or store's `optionSources` twice; the one remaining check refuses every value but `"default"` and `"config"`.
