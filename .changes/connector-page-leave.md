---
type: fixed
---

Leaving a connector page while its read is in flight no longer shows the connector as failed. The row returns to what it last showed, an earlier "Couldn't load" included, and is read again shortly after; a read that times out or fails still shows as failed. Opening a connector while a page refresh is still reading it no longer leaves its page loading with Refresh catalog disabled.
