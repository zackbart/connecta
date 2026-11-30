---
type: changed
---

`@zackbart/connecta-eve`'s `connectaInstructions` now caps the connector roster in Eve's guide at 2,048 bytes by default, up from 512, so a pool of a few dozen connectors with read-first guides is listed in full instead of collapsing to a `+N more` count. The degrade order is unchanged: titles drop first, then whole entries. Set `rosterMaxBytes` to keep the earlier cap.
