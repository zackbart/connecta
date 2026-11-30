---
type: fixed
---

The Activity search, on the Activity page and on a connector's Activity tab, keeps every character of fast input such as autofill, input-method commits and synthesized key bursts, which it used to drop while `?q=` caught up, and still adds one history entry per edit. Text an input method is composing no longer reaches `?q=` or history until it is committed, a cancelled composition adds nothing, and Back, Forward or another navigation during a composition leaves the field showing the URL's query.
