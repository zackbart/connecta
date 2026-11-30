---
type: changed
---

`@zackbart/connecta-eve`'s `connectaInstructions` now caps the connector roster in Eve's guide at 2,048 UTF-8 bytes by default, up from 512, so more connectors are named before the roster degrades. The degrade order is unchanged: titles drop first, then whole entries give way to a `+N more` count. Set `rosterMaxBytes: 512` to restore the earlier cap.
